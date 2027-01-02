import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { posSaleV2RouteAccess } from '../api/src/access-control/route-inventory/f5-pdv-venda.js';
import { membershipRoleToActorRole } from '../api/src/security/rbac/membership-actor-role.js';
import { buildTestApp } from './helpers/app.js';
import { CLIENTE, PRODUTO, companyId as company, fakeSaleV2Backend, shiftId, tenantId as tenant, terminalId } from './helpers/pos-sale-v2-fake.js';

import type { FastifyInstance } from 'fastify';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';
import type { ReceiptReader } from '../api/src/pos/receipt/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F5-D3: rotas /api/pos/v2/sales* (plugin pos-v2-sales) com a venda v2 num backend de teste. Acesso antes do corpo e de
 * qualquer leitura (403 sem abrir transação), cancelar = caixa: EXCLUIR (pos.delete, ADR-0008 §2.2), "só os seus" pelo dono do
 * turno (404 igual ao inexistente), chave derivada com repetição (201 → 200 replayed), corpo estrito (nenhum dado de cartão) e
 * a NFC-e que espera o espelho em Vendas. O perfil de cada pessoa é o preset de presets.ts.
 */
const people = {
  'dono-1': 'dono',
  'atendente-1': 'atendente',
  'financeiro-1': 'financeiro',
  'vendedor-1': 'vendedor',
  'caixa-1': 'operador_caixa',
  'caixa-2': 'operador_caixa',
} as const satisfies Record<string, PresetProfileKey>;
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

async function appWith(options: { syncFails?: boolean; ownerUnits?: string[] } = {}) {
  const ids = Object.keys(people) as Person[];
  const fake = fakeSaleV2Backend();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const syncs: string[] = [];
  // Junção F5 onda 4: o plugin vem do app de teste (opção `posV2Sales`), com as dependências deste teste.
  context = await buildTestApp({}, {
    posV2Sales: {
      backend: fake.backend, receiptReader: fakeReceiptReader(events), tefProvider: null, audit, requireModule: async () => undefined,
      salesSync: async (_request, _scope, sale, action) => { syncs.push(`${action}:${sale.id}`); return !options.syncFails; },
      // FIX-F5-O4 (M5): as unidades da empresa que o DONO alcança (o padrão lê `business_units`).
      ownerBusinessUnitIds: async () => [...(options.ownerUnits ?? [])],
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
  // A cliente SINTETICA é pessoa comum: de 2027 em diante a venda pergunta se quem compra é órgão público, e a pergunta padrão lê o Postgres.
  vi.spyOn(app.posSales, 'buyerRefusal').mockResolvedValue(null);
  const transactions = vi.spyOn(fake.backend, 'transaction');
  return { app, fake, transactions, events, syncs };
}

/** As impressões são contadas na própria trilha, como no Postgres. */
function fakeReceiptReader(events: AuditEvent[]): ReceiptReader<unknown> {
  return {
    identity: async () => ({
      timeZone: 'America/Manaus', terminal: 'Caixa 1', companyName: 'Empresa SINTETICO', legalName: null, cnpj: '11222333000181', phone: null,
      street: null, number: null, complement: null, district: null, city: null, uf: null, postalCode: null, establishment: null,
    }),
    facts: async () => ({ operator: 'Caixa 1', soldOfflineAt: null }),
    client: async () => ({ name: 'Maria SINTETICO', document: { kind: 'cpf', value: '52998224725' }, roles: ['customer'], ownerId: 'dono-1' }),
    prints: async (_tx, _scope, saleId) => events.filter((event) => event.recordId === saleId && event.action.startsWith('pos.receipt.'))
      .map((event) => ({ printId: String(event.after?.printId), copy: Number(event.after?.via) })),
  };
}

async function call(app: FastifyInstance, person: Person, method: 'GET' | 'POST', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: { authorization: `Bearer ${await token(person)}` }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, body: response.json() as { data?: Record<string, unknown> & { sale?: Record<string, unknown>; preview?: Record<string, unknown>; items?: Array<Record<string, unknown>> }; error?: { code?: string; message?: string } } };
}

const saleBody = (extra: Record<string, unknown> = {}) => ({
  deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId, shiftId,
  items: [{ productId: PRODUTO, qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0 }], discountCents: 0,
  payments: [{ method: 'dinheiro', amountCents: 6000 }], changeCents: 1000, ...extra,
});

describe('F5-D3: rotas /api/pos/v2/sales — acesso antes do corpo', () => {
  it('o fragmento de acesso cobre as 9 rotas do plugin; cancelar exige caixa: excluir', () => {
    expect(Object.keys(posSaleV2RouteAccess.routes).sort()).toEqual([
      'GET /api/pos/v2/sales', 'GET /api/pos/v2/sales/:id', 'GET /api/pos/v2/sales/:id/cancel-preview', 'GET /api/pos/v2/sales/:id/receipt', 'GET /api/pos/v2/terminals/:id/receipt-header',
      'POST /api/pos/v2/sales', 'POST /api/pos/v2/sales/:id/cancel', 'POST /api/pos/v2/sales/:id/receipt/prints', 'POST /api/pos/v2/sales/preview',
    ]);
    // Junção O4 (revisão dos testes da D3): a decisão EXATA de cada rota (antes só "contém delete" no texto da decisão).
    const checks = Object.fromEntries(Object.entries(posSaleV2RouteAccess.routes).map(([route, decision]) => [route, decision.kind === 'profile' ? [decision.probe, decision.checks] : decision.kind]));
    expect(checks).toEqual({
      'POST /api/pos/v2/sales/preview': ['deny', [['pos', 'create']]],
      'POST /api/pos/v2/sales': ['deny', [['pos', 'create']]],
      'GET /api/pos/v2/sales': ['deny', [['pos', 'view']]],
      'GET /api/pos/v2/sales/:id': ['deny', [['pos', 'view']]],
      'GET /api/pos/v2/sales/:id/receipt': ['deny', [['pos', 'view']]],
      'POST /api/pos/v2/sales/:id/receipt/prints': ['deny', [['pos', 'view']]],
      'GET /api/pos/v2/terminals/:id/receipt-header': ['deny', [['pos', 'view']]],
      'GET /api/pos/v2/sales/:id/cancel-preview': ['deny', [['pos', 'delete']]],
      'POST /api/pos/v2/sales/:id/cancel': ['deny', [['pos', 'delete']]],
    });
  });

  it('perfil sem permissão recebe 403 antes de ler o corpo e antes de qualquer leitura (nenhuma transação aberta)', async () => {
    const { app, transactions } = await appWith();
    const id = randomUUID();
    for (const [method, url] of [
      ['POST', '/api/pos/v2/sales'], ['POST', '/api/pos/v2/sales/preview'], ['GET', '/api/pos/v2/sales'], ['GET', `/api/pos/v2/sales/${id}`],
      ['GET', `/api/pos/v2/sales/${id}/cancel-preview`], ['POST', `/api/pos/v2/sales/${id}/cancel`],
      ['GET', `/api/pos/v2/sales/${id}/receipt`], ['POST', `/api/pos/v2/sales/${id}/receipt/prints`], ['GET', `/api/pos/v2/terminals/${id}/receipt-header`],
    ] as const) {
      const response = await call(app, 'atendente-1', method, url, method === 'POST' ? { lixo: true } : undefined);
      expect(response.status, url).toBe(403);
      expect(response.body.error?.code, url).toBe('ACCESS_ACTION_DENIED');
    }
    expect(transactions).not.toHaveBeenCalled();
  });

  it('cancelar sem pos.delete → 403 (operador de caixa e vendedor, mesmo na própria venda), antes do corpo', async () => {
    const { app, transactions } = await appWith();
    const id = randomUUID();
    for (const person of ['caixa-1', 'vendedor-1'] as const) {
      for (const [method, url] of [['GET', `/api/pos/v2/sales/${id}/cancel-preview`], ['POST', `/api/pos/v2/sales/${id}/cancel`]] as const) {
        const response = await call(app, person, method, url, method === 'POST' ? {} : undefined);
        expect(response.status, `${person} ${url}`).toBe(403);
        expect(response.body.error?.code, `${person} ${url}`).toBe('ACCESS_ACTION_DENIED');
      }
    }
    expect(transactions).not.toHaveBeenCalled();
  });

  it('corpo estrito: campo desconhecido (ex.: número do cartão) → 400; nenhuma gravação', async () => {
    const { app, fake } = await appWith();
    const response = await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', saleBody({ payments: [{ method: 'credito', amountCents: 5000, cardNumber: '4111111111111111' }], changeCents: 0 }));
    expect(response.status).toBe(400);
    expect(fake.log).not.toContain('claim');
  });
});

describe('F5-D3: rotas /api/pos/v2/sales — venda, repetição, "só os seus" e cancelamento', () => {
  it('venda 201 com totais e troco em centavos; mesma chave e mesmo corpo → 200 replayed (a mesma venda); outro corpo → 409', async () => {
    const { app, events, syncs } = await appWith();
    const body = saleBody();
    const first = await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data?.sale).toMatchObject({ totalCents: 5000, changeCents: 1000, subtotalCents: 5000, fiscal: { canIssue: true } });
    expect(first.body.data?.replayed).toBe(false);
    const again = await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', body);
    expect(again.status).toBe(200);
    expect(again.body.data?.sale?.id).toBe(first.body.data?.sale?.id);
    expect(again.body.data?.replayed).toBe(true);
    const conflict = await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', { ...body, payments: [{ method: 'dinheiro', amountCents: 5000 }], changeCents: 0 });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error?.code).toBe('POS_IDEMPOTENCY_CONFLICT');
    expect(events.map((event) => event.action)).toEqual(['pos.sale.created']);
    expect(syncs.filter((entry) => entry.startsWith('espelhar:'))).toHaveLength(2);
  });

  it('espelho em Vendas falhou depois do commit: a venda fica gravada e a NFC-e aguarda o envio (canIssue false com o motivo)', async () => {
    const { app } = await appWith({ syncFails: true });
    const response = await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', saleBody());
    expect(response.status).toBe(201);
    expect(response.body.data?.sale).toMatchObject({ status: 'concluida', fiscal: { canIssue: false, reason: expect.stringContaining('Vendas') } });
  });

  it('pagamentos que não fecham → 422 POS_PAYMENTS_MISMATCH; troco maior que o dinheiro → 422 POS_CHANGE_INVALID', async () => {
    const { app } = await appWith();
    expect((await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', saleBody({ payments: [{ method: 'pix', amountCents: 4000 }], changeCents: 0 }))).body.error?.code).toBe('POS_PAYMENTS_MISMATCH');
    expect((await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', saleBody({ payments: [{ method: 'dinheiro', amountCents: 500 }, { method: 'pix', amountCents: 5000 }], changeCents: 501 }))).body.error?.code)
      .toBe('POS_CHANGE_INVALID');
  });

  it('operador só vê as vendas dos turnos que abriu: venda de outro → 404; dono cancela com a prévia', async () => {
    const { app, fake } = await appWith();
    const created = await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', saleBody());
    const id = created.body.data!.sale!.id as string;
    expect((await call(app, 'caixa-2', 'GET', `/api/pos/v2/sales/${id}`)).status).toBe(404);
    expect((await call(app, 'caixa-1', 'GET', `/api/pos/v2/sales/${id}`)).status).toBe(200);
    // FIX-F5-O4 (B6): o RESULTADO da lista também é conferido (antes só o log da chamada).
    const foreign = await call(app, 'caixa-2', 'GET', '/api/pos/v2/sales');
    const owner = await call(app, 'dono-1', 'GET', '/api/pos/v2/sales');
    const mine = await call(app, 'caixa-1', 'GET', '/api/pos/v2/sales');
    expect(fake.log).toEqual(expect.arrayContaining(['list:caixa-2', 'list:todos', 'list:caixa-1']));
    expect(foreign.body.data?.items).toEqual([]);
    expect(owner.body.data?.items?.map((sale) => sale.id)).toEqual([id]);
    expect(mine.body.data?.items?.map((sale) => sale.id)).toEqual([id]);

    const preview = await call(app, 'dono-1', 'GET', `/api/pos/v2/sales/${id}/cancel-preview`);
    expect(preview.status).toBe(200);
    expect(preview.body.data?.preview).toMatchObject({ refundCashCents: 5000 });
    const stale = await call(app, 'dono-1', 'POST', `/api/pos/v2/sales/${id}/cancel`, { idempotencyKey: `cancelar-${randomUUID()}`, previewHash: 'f'.repeat(64), reason: 'Cliente desistiu da compra' });
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe('POS_SALE_PREVIEW_STALE');
    const canceled = await call(app, 'dono-1', 'POST', `/api/pos/v2/sales/${id}/cancel`, {
      idempotencyKey: `cancelar-${randomUUID()}`, previewHash: preview.body.data!.preview!.previewHash, reason: 'Cliente desistiu da compra',
    });
    expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
    expect(canceled.body.data?.sale).toMatchObject({ status: 'cancelada', fiscal: { canIssue: false } });
  });

  it('FIX-F6-FINAL: comprovante pela rota — 200 com CPF mascarado, 201 na 1ª via e na segunda via, 200 na repetição, 404 para outro operador, corpo estrito', async () => {
    const { app, events } = await appWith();
    const created = await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', saleBody({ clientId: CLIENTE }));
    const url = `/api/pos/v2/sales/${created.body.data!.sale!.id as string}/receipt`;
    const seen = await call(app, 'dono-1', 'GET', url);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(seen.body.data).toMatchObject({ receipt: { totalCents: 5000, changeCents: 1000, timeZone: 'America/Manaus', client: { name: 'Maria SINTETICO', document: '***.982.247-**' }, prints: 0 } });
    expect((await call(app, 'caixa-1', 'GET', url)).body.data).toMatchObject({ receipt: { client: null, clientHidden: true } });
    expect((await call(app, 'caixa-2', 'GET', url)).status).toBe(404);
    expect((await call(app, 'caixa-1', 'GET', `/api/pos/v2/terminals/${terminalId}/receipt-header`)).body.data).toMatchObject({ header: { terminal: 'Caixa 1', timeZone: 'America/Manaus', company: { name: 'Empresa SINTETICO', document: '11.222.333/0001-81' } } });
    expect((await call(app, 'caixa-1', 'GET', `/api/pos/v2/terminals/${randomUUID()}/receipt-header`)).status).toBe(404);
    const body = { printId: randomUUID(), paper: '80mm' };
    expect(await call(app, 'caixa-1', 'POST', `${url}/prints`, body)).toMatchObject({ status: 201, body: { data: { copy: 1, replayed: false } } });
    expect(await call(app, 'caixa-1', 'POST', `${url}/prints`, body)).toMatchObject({ status: 200, body: { data: { copy: 1, replayed: true } } });
    expect(await call(app, 'caixa-1', 'POST', `${url}/prints`, { ...body, printId: randomUUID() })).toMatchObject({ status: 201, body: { data: { copy: 2 } } });
    expect((await call(app, 'caixa-2', 'POST', `${url}/prints`, { ...body, printId: randomUUID() })).status).toBe(404);
    for (const wrong of [{ ...body, paper: '76mm' }, { ...body, via: 1 }, { paper: '80mm' }]) expect((await call(app, 'caixa-1', 'POST', `${url}/prints`, wrong)).status).toBe(400);
    expect(events.map((event) => event.action)).toEqual(['pos.sale.created', 'pos.receipt.printed', 'pos.receipt.reprinted']);
  });

  it('correção O8 (P-D7-e): venda de turno em fechamento → prévia e cancelamento 409 POS_SHIFT_CLOSING; nada muda; aberto, fechado e divergente cancelam', async () => {
    const { app, fake, events } = await appWith();
    const created = await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', saleBody());
    const id = created.body.data!.sale!.id as string;
    const preview = await call(app, 'dono-1', 'GET', `/api/pos/v2/sales/${id}/cancel-preview`);
    fake.setShiftStatus('fechando');
    const blockedPreview = await call(app, 'dono-1', 'GET', `/api/pos/v2/sales/${id}/cancel-preview`);
    expect(blockedPreview.status).toBe(409);
    expect(blockedPreview.body.error).toMatchObject({ code: 'POS_SHIFT_CLOSING', message: expect.stringMatching(/Cancele o fechamento antes de estornar a venda/u) });
    const blocked = await call(app, 'dono-1', 'POST', `/api/pos/v2/sales/${id}/cancel`, {
      idempotencyKey: `cancelar-${randomUUID()}`, previewHash: preview.body.data!.preview!.previewHash, reason: 'Cliente desistiu da compra',
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error?.code).toBe('POS_SHIFT_CLOSING');
    expect(fake.sales.get(id)!.status).toBe('concluida');
    expect(fake.log).not.toContain('markCanceled');
    expect(events.map((event) => event.action)).toEqual(['pos.sale.created']);
    fake.setShiftStatus('aberto');
    for (const status of ['aberto', 'fechado', 'divergente'] as const) {
      const sale = await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', saleBody());
      expect(sale.status, `${status} ${JSON.stringify(sale.body)}`).toBe(201);
      const saleId = sale.body.data!.sale!.id as string;
      fake.setShiftStatus(status);
      const next = await call(app, 'dono-1', 'GET', `/api/pos/v2/sales/${saleId}/cancel-preview`);
      expect(next.status, status).toBe(200);
      const canceled = await call(app, 'dono-1', 'POST', `/api/pos/v2/sales/${saleId}/cancel`, {
        idempotencyKey: `cancelar-${randomUUID()}`, previewHash: next.body.data!.preview!.previewHash, reason: 'Cliente desistiu da compra',
      });
      expect(canceled.status, `${status} ${JSON.stringify(canceled.body)}`).toBe(200);
      expect(canceled.body.data?.sale).toMatchObject({ status: 'cancelada' });
      fake.setShiftStatus('aberto');
    }
  });

  it('venda em turno de outro operador (só os seus) → 404 POS_SHIFT_NOT_FOUND, sem revelar que existe', async () => {
    const { app, fake } = await appWith();
    const response = await call(app, 'caixa-2', 'POST', '/api/pos/v2/sales', saleBody());
    expect(response.status).toBe(404);
    expect(response.body.error?.code).toBe('POS_SHIFT_NOT_FOUND');
    expect(fake.log).not.toContain('claim');
  });

  it('FIX-F5-O4 M5: o DONO sem vínculo de unidade age em todas as unidades da empresa; quem não é dono fica na lista da sessão (vazia = só sem unidade)', async () => {
    const UNITS = ['aaaaaaaa-0000-4000-8000-0000000000a2', 'aaaaaaaa-0000-4000-8000-0000000000a1'];
    const { app, transactions } = await appWith({ ownerUnits: UNITS });
    const scopeOfLastTransaction = () => transactions.mock.calls[transactions.mock.calls.length - 1]![0] as { businessUnitIds?: string[] };
    expect((await call(app, 'dono-1', 'GET', '/api/pos/v2/sales')).status).toBe(200);
    expect(scopeOfLastTransaction().businessUnitIds).toEqual([...UNITS].sort());
    // Operador de caixa e financeiro sem vínculo de unidade: lista VAZIA (nunca "sem filtro").
    for (const person of ['caixa-1', 'financeiro-1'] as const) {
      expect((await call(app, person, 'GET', '/api/pos/v2/sales')).status).toBe(200);
      expect(scopeOfLastTransaction().businessUnitIds, person).toEqual([]);
    }
  });

  it('mensagens de erro em português', async () => {
    const { app } = await appWith();
    const english = /\b(the|is|was|not|already|required|invalid)\b/iu;
    for (const body of [saleBody({ payments: [{ method: 'pix', amountCents: 1 }], changeCents: 0 }), saleBody({ shiftId: randomUUID() })]) {
      const response = await call(app, 'caixa-1', 'POST', '/api/pos/v2/sales', body);
      expect(response.body.error?.message ?? '').not.toMatch(english);
    }
  });
});
