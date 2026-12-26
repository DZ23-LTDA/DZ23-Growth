import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { buildTestApp } from './helpers/app.js';
import { NOW, fakeOfflineSync } from './helpers/pos-offline-sync-fake.js';
import { PRODUTO, companyId, shiftId, tenantId, terminalId } from './helpers/pos-sale-v2-fake.js';

import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * SEG-13: a venda feita sem internet sempre entra; o servidor confere a alçada de desconto e, acima dela, a venda fica "precisa de
 * aprovação do gerente" até OUTRA pessoa com a permissão decidir. O item custa 5 000 centavos (1,5 × 3 333, meio-par).
 * Dados SINTETICOS.
 */
const people = { 'dono-1': 'dono', 'gerente-1': 'administrador', 'caixa-1': 'operador_caixa' } as const satisfies Record<string, PresetProfileKey>;
type Person = keyof typeof people;
type Approval = { state: string; diffCents: number; decidedBy: string | null; reason: string | null } | null;
type Row = { id: string; state: string; saleId: string | null; deviceId: string; operatorName: string | null; approval: Approval };
type Body = { data?: { result?: Record<string, unknown>; items?: Row[]; offlineSale?: Row }; error?: { code?: string } };

function accessOf(person: Person): EffectiveAccess {
  const preset = PRESET_PROFILES[people[person]];
  return {
    profileId: person, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

let close: (() => Promise<unknown>) | undefined;
afterEach(async () => { vi.restoreAllMocks(); await close?.(); close = undefined; });

async function pos(options: { maxDiscountBp?: number; seller?: Person } = {}) {
  const ids = Object.keys(people) as Person[];
  const seller = options.seller ?? 'caixa-1';
  const env = fakeOfflineSync({ shiftOwner: seller, ...(options.maxDiscountBp === undefined ? {} : { maxDiscountBp: options.maxDiscountBp }) });
  const trail: Array<{ action: string; after: Record<string, unknown> }> = [];
  const audit = { record: async (_request: unknown, event: { action: string; after?: Record<string, unknown> }) => {
    trail.push({ action: event.action, after: event.after ?? {} });
  } } as unknown as AuditSink;
  const context = await buildTestApp({}, {
    posSync: { backend: env.backend, audit, requireModule: async () => undefined, ownerBusinessUnitIds: async () => [], now: () => new Date(NOW), salesSync: async () => true },
    usersFallbackData: { users: ids.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: NOW, updatedAt: NOW })) },
    membershipFallbackData: {
      tenantMemberships: ids.map((id) => ({ actorId: id, tenantId, role: 'operator', status: 'active' as const })),
      companyMemberships: ids.map((id) => ({ actorId: id, tenantId, companyId, role: 'manager', status: 'active' as const })),
    },
  });
  close = () => context.app.close();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => accessOf(request.actor!.id as Person));
  const call = async (person: Person, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => {
    const now = Math.floor(Date.now() / 1000);
    const claims: Partial<JwtClaimsPayload> = { tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId, tenantId }] };
    const token = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(person).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    const response = await context.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: response.statusCode, body: response.json() as Body };
  };
  const deviceId = randomUUID();
  expect((await call(seller, 'POST', '/api/pos/v2/devices', { deviceId, terminalId })).status).toBe(201);
  const send = async (unitPriceCents: number, extra: Record<string, unknown> = {}, productId = PRODUTO) => {
    const totalCents = { 1: 2, 2999: 4498, 3000: 4500, 3333: 5000, 4000: 6000 }[unitPriceCents]!;
    const response = await call(seller, 'POST', `/api/pos/v2/devices/${deviceId}/sales`, {
      deviceId, clientSaleId: randomUUID(), terminalId, shiftId, vendor: 'Bia SINTETICO',
      items: [{ productId, qtyMilli: 1500, unitPriceCents, discountCents: 0, name: 'Caneta SINTETICO' }], discountCents: 0,
      payments: [{ method: 'dinheiro', amountCents: totalCents }], changeCents: 0, offline: { soldAt: '2026-12-14T12:30:00.000Z' }, ...extra,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.data!.result!;
  };
  const list = async (person: Person, query = '') => (await call(person, 'GET', `/api/pos/v2/offline-sales${query}`)).body.data!.items!;
  return { env, trail, call, deviceId, send, list };
}

describe('SEG-13: alçada da venda feita sem internet', () => {
  it('abaixo do permitido: a venda entra e fica à espera do gerente, com a diferença em centavos, quem vendeu e o aparelho', async () => {
    const { env, trail, send, list, deviceId } = await pos({ maxDiscountBp: 1_000 });
    const result = await send(1);
    expect(result).toMatchObject({ state: 'aceita', approval: { state: 'pendente', diffCents: 4998 } });
    expect(env.sales.size).toBe(1);
    expect(await list('dono-1', '?approval=pendente')).toMatchObject([{ id: result.offlineSaleId, saleId: result.saleId, deviceId, operatorName: 'Caixa 1',
      approval: { state: 'pendente', diffCents: 4998, decidedBy: null } }]);
    expect(trail.filter((event) => event.action === 'pos.offline_sale.approval_requested')).toMatchObject([{ after: { diferencaCents: 4998, aparelho: deviceId } }]);
  });

  it('no limite, acima do catálogo ou em empresa sem limite configurado a venda entra sem pedir aprovação', async () => {
    const limited = await pos({ maxDiscountBp: 1_000 });
    for (const price of [3000, 3333, 4000]) expect(await limited.send(price), String(price)).toMatchObject({ state: 'aceita', approval: null });
    expect(await limited.send(2999)).toMatchObject({ approval: { state: 'pendente', diffCents: 502 } });
    await close?.();
    expect(await (await pos()).send(1)).toMatchObject({ state: 'aceita', approval: null });
  });

  it('item cobrado acima do catálogo não compensa o que saiu abaixo, e item fora do catálogo espera a conferência', async () => {
    const { send } = await pos({ maxDiscountBp: 1_000 });
    const mixed = await send(1, {
      items: [{ productId: PRODUTO, qtyMilli: 1500, unitPriceCents: 1, discountCents: 0 }, { productId: PRODUTO, qtyMilli: 1500, unitPriceCents: 6666, discountCents: 0 }],
      payments: [{ method: 'dinheiro', amountCents: 10_001 }],
    });
    expect(mixed).toMatchObject({ approval: { state: 'pendente', diffCents: 4998 } });
    expect(await send(3333, {}, randomUUID())).toMatchObject({ state: 'pendencia_estoque', approval: { state: 'pendente', diffCents: 0 } });
  });

  it('aprovar e contestar são de outra pessoa com a permissão, uma vez só, com histórico; a venda não muda', async () => {
    const { env, trail, send, call, list } = await pos({ maxDiscountBp: 1_000 });
    const first = String((await send(1)).offlineSaleId);
    const second = String((await send(1)).offlineSaleId);
    const url = (id: string, kind: 'approve' | 'contest') => `/api/pos/v2/offline-sales/${id}/${kind}`;
    expect((await call('caixa-1', 'POST', url(first, 'approve'), {})).status).toBe(403);
    expect((await call('gerente-1', 'POST', url(first, 'contest'), { reason: 'curto' })).body.error?.code).toBe('POS_OFFLINE_REASON_REQUIRED');
    const approved = await call('gerente-1', 'POST', url(first, 'approve'), {});
    expect([approved.status, approved.body.data?.offlineSale?.approval]).toMatchObject([200, { state: 'aprovada', decidedBy: 'gerente-1', diffCents: 4998 }]);
    expect((await call('dono-1', 'POST', url(first, 'contest'), { reason: 'Mudou de ideia SINTETICO' })).body.error?.code).toBe('POS_OFFLINE_APPROVAL_NOT_PENDING');
    const contested = await call('dono-1', 'POST', url(second, 'contest'), { reason: 'Preço muito abaixo da tabela SINTETICO' });
    expect(contested.body.data?.offlineSale?.approval).toMatchObject({ state: 'contestada', decidedBy: 'dono-1', reason: 'Preço muito abaixo da tabela SINTETICO' });
    expect(await list('dono-1', '?approval=pendente')).toEqual([]);
    expect(env.sales.size).toBe(2);
    expect([...env.sales.values()].map((sale) => sale.status)).toEqual(['concluida', 'concluida']);
    expect(trail.map((event) => event.action)).toEqual(expect.arrayContaining(['pos.offline_sale.approval_approved', 'pos.offline_sale.approval_contested']));
  });

  it('quem vendeu não decide a própria venda, mesmo com a permissão', async () => {
    const { env, send, call } = await pos({ maxDiscountBp: 1_000, seller: 'gerente-1' });
    // Quem tem a permissão vende abaixo do limite sem pedir aprovação, como na venda com internet.
    expect(await send(1)).toMatchObject({ approval: null });
    const [row] = [...env.offline.values()];
    env.offline.set(row!.id, { ...row!, approval: { state: 'pendente', diffCents: 4998, decidedAt: null, decidedBy: null, reason: null } });
    const own = await call('gerente-1', 'POST', `/api/pos/v2/offline-sales/${row!.id}/approve`, {});
    expect([own.status, own.body.error?.code]).toEqual([403, 'POS_OFFLINE_APPROVAL_OTHER_PERSON']);
    expect((await call('dono-1', 'POST', `/api/pos/v2/offline-sales/${row!.id}/approve`, {})).status).toBe(200);
  });
});
