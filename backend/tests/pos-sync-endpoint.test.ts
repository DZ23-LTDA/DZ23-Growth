import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { InventoryLedgerError } from '../api/src/inventory/ledger/index.js';
import { membershipRoleToActorRole } from '../api/src/security/rbac/membership-actor-role.js';
import { buildTestApp } from './helpers/app.js';
import { NOW, fakeOfflineSync } from './helpers/pos-offline-sync-fake.js';
import { PRODUTO, companyId as company, shiftId, tenantId as tenant, terminalId } from './helpers/pos-sale-v2-fake.js';

import type { FastifyInstance } from 'fastify';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F5 FIX-O6 lote A (D-13): rotas /api/pos/v2/offline-sales/* (plugin pos-sync) sobre a fila falsa da D6. Estornar a venda offline
 * pendente cancela a venda pela D3 E dispara, depois do commit, o espelho `cancelar` em Vendas (a venda e a comissão espelhadas não
 * ficam de pé até a próxima venda do PDV). A repetição do estorno (já resolvida → 409) não espelha de novo; a falha do espelho
 * fica só no log (a pendência `cancelar` continua gravada) e não desfaz o estorno. Dados SINTETICOS.
 */
const people = { 'dono-1': 'dono', 'caixa-1': 'operador_caixa' } as const satisfies Record<string, PresetProfileKey>;
type Person = keyof typeof people;

function accessOf(person: Person): EffectiveAccess {
  const preset = PRESET_PROFILES[people[person]];
  return {
    profileId: `perfil-${people[person]}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

async function token(person: Person): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const role = membershipRoleToActorRole('manager')!;
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role, allowedRoles: [role], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(person).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await context?.app.close();
  context = undefined;
});

const insufficient = () => new InventoryLedgerError('INVENTORY_INSUFFICIENT_STOCK', undefined, { productId: PRODUTO, availableQtyMilli: 0 });

async function appWith(options: { cancelFails?: boolean } = {}) {
  const ids = Object.keys(people) as Person[];
  const env = fakeOfflineSync({ stockError: insufficient() });
  const audit: AuditSink = { record: async () => undefined };
  const syncs: string[] = [];
  context = await buildTestApp({}, {
    posSync: {
      backend: env.backend, audit, requireModule: async () => undefined, ownerBusinessUnitIds: async () => [], now: () => new Date(NOW),
      salesSync: async (_request, _scope, sale, action) => {
        syncs.push(`${action}:${sale.id}`);
        if (action === 'cancelar' && options.cancelFails) throw new Error('Vendas fora do ar SINTETICO');
        return true;
      },
    },
    usersFallbackData: {
      users: ids.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z' })),
    },
    membershipFallbackData: {
      tenantMemberships: ids.map((id) => ({ actorId: id, tenantId: tenant, role: 'operator', status: 'active' as const })),
      companyMemberships: ids.map((id) => ({ actorId: id, tenantId: tenant, companyId: company, role: 'manager', status: 'active' as const })),
    },
  });
  const { app } = context;
  vi.spyOn(app.access, 'forRequest').mockImplementation(async (request) => accessOf(request.actor!.id as Person));
  return { app, env, syncs };
}

type Body = { data?: Record<string, unknown> & { result?: Record<string, unknown>; preview?: { cancelPreview?: { previewHash?: string } }; offlineSale?: Record<string, unknown> }; error?: { code?: string } };

async function call(app: FastifyInstance, person: Person, method: 'GET' | 'POST', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: { authorization: `Bearer ${await token(person)}` }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, body: response.json() as Body };
}

/** Aparelho registrado e uma venda offline sem saldo (vira pendência de estoque); devolve a venda e a prévia do estorno. */
async function pendingSale(app: FastifyInstance) {
  const deviceId = randomUUID();
  expect((await call(app, 'caixa-1', 'POST', '/api/pos/v2/devices', { deviceId, terminalId })).status).toBe(201);
  const sent = await call(app, 'caixa-1', 'POST', `/api/pos/v2/devices/${deviceId}/sales`, {
    deviceId, clientSaleId: randomUUID(), terminalId, shiftId,
    items: [{ productId: PRODUTO, qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0, name: 'Caneta SINTETICO' }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: 6000 }], changeCents: 1000, offline: { soldAt: '2026-12-14T12:30:00.000Z' },
  });
  expect(sent.status).toBe(200);
  const result = sent.body.data!.result as { state: string; saleId: string; offlineSaleId: string };
  expect(result.state).toBe('pendencia_estoque');
  const preview = await call(app, 'dono-1', 'GET', `/api/pos/v2/offline-sales/${result.offlineSaleId}/resolve-preview`);
  expect(preview.status).toBe(200);
  const previewHash = preview.body.data!.preview!.cancelPreview!.previewHash!;
  expect(previewHash).toMatch(/^[0-9a-f]{64}$/u);
  return { ...result, previewHash };
}

describe('lista de vendas sem internet: o filtro das fora do normal', () => {
  it('chega à consulta para quem confere a empresa inteira; quem só opera o caixa recebe 403', async () => {
    const { app } = await appWith();
    const { offlineSaleId } = await pendingSale(app);
    const items = async (query: string) => ((await call(app, 'dono-1', 'GET', `/api/pos/v2/offline-sales${query}`)).body.data as unknown as { items: Array<{ id: string }> }).items.map((item) => item.id);
    expect(await items('')).toEqual([offlineSaleId]);
    expect(await items('?unusual=true')).toEqual([]);
    expect((await call(app, 'caixa-1', 'GET', '/api/pos/v2/offline-sales?unusual=true')).status).toBe(403);
    expect((await call(app, 'dono-1', 'GET', '/api/pos/v2/offline-sales?unusual=talvez')).status).toBe(400);
  });
});

describe('F5 FIX-O6 D-13: estorno da venda offline pendente espelha o cancelamento em Vendas', () => {
  it('estornar chama o espelho `cancelar` uma vez depois do commit; repetir (409) não chama de novo', async () => {
    const { app, env, syncs } = await appWith();
    const { saleId, offlineSaleId, previewHash } = await pendingSale(app);
    expect(syncs).toEqual([`espelhar:${saleId}`]);

    const reversed = await call(app, 'dono-1', 'POST', `/api/pos/v2/offline-sales/${offlineSaleId}/reverse`, { previewHash, reason: 'Mercadoria não existia no estoque SINTETICO' });
    expect(reversed.status).toBe(200);
    expect(reversed.body.data!.offlineSale).toMatchObject({ resolution: 'estornada' });
    expect(env.sales.get(saleId)!.status).toBe('cancelada');
    expect(syncs).toEqual([`espelhar:${saleId}`, `cancelar:${saleId}`]);

    const again = await call(app, 'dono-1', 'POST', `/api/pos/v2/offline-sales/${offlineSaleId}/reverse`, { previewHash, reason: 'Mercadoria não existia no estoque SINTETICO' });
    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe('POS_OFFLINE_SALE_NOT_PENDING');
    expect(syncs.filter((entry) => entry.startsWith('cancelar:'))).toHaveLength(1);
  });

  it('"baixar agora" não espelha cancelamento (só o estorno cancela a venda)', async () => {
    const { app, env, syncs } = await appWith();
    const { saleId, offlineSaleId } = await pendingSale(app);
    delete env.saleOptions.stockError;
    const preview = await call(app, 'dono-1', 'GET', `/api/pos/v2/offline-sales/${offlineSaleId}/resolve-preview`);
    const stockNowPreviewHash = (preview.body.data!.preview as { stockNowPreviewHash: string }).stockNowPreviewHash;
    const done = await call(app, 'dono-1', 'POST', `/api/pos/v2/offline-sales/${offlineSaleId}/stock-now`, { previewHash: stockNowPreviewHash });
    expect(done.status).toBe(200);
    expect(syncs).toEqual([`espelhar:${saleId}`]);
  });

  it('o espelho que falha depois do estorno fica só no log: a resposta é 200 e a venda continua cancelada', async () => {
    const { app, env, syncs } = await appWith({ cancelFails: true });
    const { saleId, offlineSaleId, previewHash } = await pendingSale(app);
    const logged = vi.spyOn(app.log, 'error');
    const reversed = await call(app, 'dono-1', 'POST', `/api/pos/v2/offline-sales/${offlineSaleId}/reverse`, { previewHash, reason: 'Mercadoria não existia no estoque SINTETICO' });
    expect(reversed.status).toBe(200);
    expect(env.sales.get(saleId)!.status).toBe('cancelada');
    expect(syncs).toEqual([`espelhar:${saleId}`, `cancelar:${saleId}`]);
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ saleId, action: 'cancelar' }), expect.stringContaining('pendência mantida'));
  });
});
