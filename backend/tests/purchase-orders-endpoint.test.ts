import { afterEach, describe, expect, it, vi } from 'vitest';

import { purchasesRouteAccess } from '../api/src/access-control/route-inventory/f5-compras.js';
import { PurchaseOrderService } from '../api/src/purchases/orders/order.service.js';
import { inMemoryPurchaseBackend } from '../api/src/purchases/purchases.backend.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { APPROVER, BUYER, BUYER_APPROVER, OWN_ONLY_BUYER, P, PURCHASE_OTHER_SCOPE, accessWith, planOrderInput } from './helpers/purchase-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { PurchasesPluginDependencies } from '../api/src/plugins/purchases-orders.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * F5-C1: API de compras no app de teste sem banco (repositórios em memória; o Postgres real está em
 * f5-compras.integration.test.ts). Pipeline: sessão (JWT) → empresa da sessão → RBAC → perfil (403 ANTES do corpo) →
 * zod (400) → serviço numa transação com a trilha.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER_PRODUCT = 'b0000000-0000-4000-8000-0000000000b9';
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const ACCESS: Record<string, EffectiveAccess> = {
  'dono-1': OWNER,
  'admin-1': BUYER_APPROVER,
  'financeiro-1': APPROVER,
  'atendente-1': BUYER,
  'vendedor-1': OWN_ONLY_BUYER,
  'leitura-1': accessWith(['view']),
  'contador-1': { ...EMPTY_ACCESS, grants: [{ resource: 'finance_payables', actions: ['view'], ownOnly: false }] },
};

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean } = {}) {
  const now = () => new Date('2027-03-10T12:00:00.000Z');
  const backend = inMemoryPurchaseBackend({ now });
  backend.references
    .addSupplier(SCOPE, { id: P.supplierA, name: 'Fornecedor A SINTETICO' })
    .addSupplier(SCOPE, { id: P.supplierB, name: 'Fornecedor B SINTETICO' })
    .addSupplier(SCOPE, { id: P.customerOnly, name: 'Cliente SINTETICO', isSupplier: false })
    .addProduct(SCOPE, { id: P.productA, name: 'Parafuso SINTETICO' })
    .addProduct(SCOPE, { id: P.productB, name: 'Porca SINTETICO' })
    .addLocation(SCOPE, { id: P.location })
    .addSupplier(PURCHASE_OTHER_SCOPE, { id: P.otherCompanySupplier, name: 'Fornecedor da B SINTETICO' })
    .addProduct(PURCHASE_OTHER_SCOPE, { id: OTHER_PRODUCT, name: 'Parafuso da B SINTETICO' })
    .addLocation(PURCHASE_OTHER_SCOPE, { id: P.otherCompanyLocation });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const purchases: PurchasesPluginDependencies = { backend, audit, now };
  // Junção F5 onda 1: helpers/app.ts aceita `purchases` e o app.ts real registra os dois plugins com ele.
  const context = await buildTestApp({}, { ...accessTestMemberData(), purchases });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const access = ACCESS[request.actor?.id ?? ''];
    if (!access) throw new Error(`perfil de teste ausente para ${request.actor?.id ?? ''}`);
    return access;
  });
  const transaction = vi.spyOn(backend, 'transaction');
  fixtures.push({ close: () => context.close() });
  const send = (actor: string, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, backend, events, send, transaction, now };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const orderBody = (over: Record<string, unknown> = {}) => ({ idempotencyKey: 'pedido-http-sintetico-0001', ...planOrderInput(), ...over });

describe('F5-C1: inventário de acesso das rotas de compras', { timeout: 60_000 }, () => {
  it('toda rota dos plugins tem decisão no fragmento f5-compras e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(purchasesRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      // FIX-O7 (P-d): + GET /api/purchases/locations (depósitos para o pedido, no plugin dos pedidos).
      .filter((route) => route.method !== 'HEAD' && /^\/api\/purchases\/(orders|quotations|approval-rule|locations)/u.test(route.path))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toHaveLength(20);
  });

  it('perfil sem purchases recebe 403 antes de ler o corpo', async () => {
    const { send, transaction } = await buildFixture({ empty: true });
    for (const route of Object.keys(purchasesRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(':id', '00000000-0000-4000-8000-000000000001');
      const response = await send('atendente-1', method, url, method === 'GET' ? undefined : { qualquer: 'coisa' });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
    // Nenhuma transação foi aberta: o perfil decidiu antes do corpo e antes de qualquer leitura.
    expect(transaction).not.toHaveBeenCalled();
  });

  it('perfil com outro recurso (contas a pagar) também recebe 403; configurar a alçada exige settings.edit', async () => {
    const { send } = await buildFixture();
    expect((await send('contador-1', 'GET', '/api/purchases/orders')).statusCode).toBe(403);
    const rule = { minTotalCents: 5000, requireDifferentApprover: true, active: true, expectedVersion: 0 };
    const denied = await send('admin-1', 'PUT', '/api/purchases/approval-rule', rule);
    expect([denied.statusCode, errorCode(denied.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    const saved = await send('dono-1', 'PUT', '/api/purchases/approval-rule', rule);
    expect([saved.statusCode, data(saved).rule.minTotalCents]).toEqual([200, 5000]);
    expect(data(await send('leitura-1', 'GET', '/api/purchases/approval-rule')).rule.version).toBe(1);
  });
});

describe('F5-C1: /api/purchases/orders', { timeout: 60_000 }, () => {
  it('cria (201), repete a chave (200, o mesmo), corpo diferente (409), campo desconhecido (400) e fornecedor sem papel (422)', async () => {
    const { send, events } = await buildFixture();
    const created = await send('atendente-1', 'POST', '/api/purchases/orders', orderBody());
    expect(created.statusCode, created.body).toBe(201);
    const order = data(created).order;
    expect(order).toMatchObject({ number: 'PC-000001', status: 'rascunho', totalCents: 8000, goodsCents: 7000, createdBy: 'atendente-1' });
    expect(order).not.toHaveProperty('idempotencyKey');
    const again = await send('atendente-1', 'POST', '/api/purchases/orders', orderBody());
    expect([again.statusCode, data(again).order.id, data(again).replayed]).toEqual([200, order.id, true]);
    const conflict = await send('atendente-1', 'POST', '/api/purchases/orders', orderBody({ freightCents: 1 }));
    expect([conflict.statusCode, errorCode(conflict.body)]).toEqual([409, 'PURCHASE_ORDER_IDEMPOTENCY_CONFLICT']);
    expect((await send('atendente-1', 'POST', '/api/purchases/orders', orderBody({ idempotencyKey: 'pedido-http-sintetico-0002', extra: 1 }))).statusCode).toBe(400);
    expect((await send('atendente-1', 'POST', '/api/purchases/orders', orderBody({ idempotencyKey: 'curta' }))).statusCode).toBe(400);
    const notSupplier = await send('atendente-1', 'POST', '/api/purchases/orders', orderBody({ idempotencyKey: 'pedido-http-sintetico-0003', supplierPartyId: P.customerOnly }));
    expect([notSupplier.statusCode, errorCode(notSupplier.body)]).toEqual([422, 'PURCHASE_SUPPLIER_INVALID']);
    expect(events.filter((event) => event.action === 'purchases.order.create')).toHaveLength(1);
  });

  it('id de outra empresa → 404 igual ao inexistente; "só os seus" não vê o pedido de outra pessoa (404)', async () => {
    const { send, backend, now } = await buildFixture();
    const foreign = await new PurchaseOrderService({ backend, now }).create({
      scope: PURCHASE_OTHER_SCOPE, actorId: 'comprador-b', access: BUYER, businessUnitIds: [], audit: async () => undefined,
    }, planOrderInput({ supplierPartyId: P.otherCompanySupplier, locationId: P.otherCompanyLocation, lines: [{ productId: OTHER_PRODUCT, qtyMilli: 1000, unitPriceCents: 100 }] }),
    'pedido-da-empresa-b-0001');
    const missing = await send('admin-1', 'GET', '/api/purchases/orders/00000000-0000-4000-8000-0000000000ff');
    const other = await send('admin-1', 'GET', `/api/purchases/orders/${foreign.order.id}`);
    expect([other.statusCode, errorCode(other.body)]).toEqual([missing.statusCode, errorCode(missing.body)]);
    expect(other.statusCode).toBe(404);
    const theirs = data(await send('atendente-1', 'POST', '/api/purchases/orders', orderBody())).order;
    expect((await send('vendedor-1', 'GET', `/api/purchases/orders/${theirs.id}`)).statusCode).toBe(404);
    expect(data(await send('vendedor-1', 'GET', '/api/purchases/orders'))).toMatchObject({ items: [], total: 0, partial: true });
  });

  it('PATCH com versão velha (409), envio, prévia, alçada (403 para quem criou) e aprovação por outra pessoa; linha do tempo', async () => {
    const { send } = await buildFixture();
    expect((await send('dono-1', 'PUT', '/api/purchases/approval-rule', { minTotalCents: 5000, requireDifferentApprover: true, active: true, expectedVersion: 0 })).statusCode).toBe(200);
    const order = data(await send('admin-1', 'POST', '/api/purchases/orders', orderBody())).order;
    const edited = await send('admin-1', 'PATCH', `/api/purchases/orders/${order.id}`, { expectedVersion: 1, freightCents: 2000 });
    expect([edited.statusCode, data(edited).order.totalCents]).toEqual([200, 9000]);
    const stale = await send('admin-1', 'PATCH', `/api/purchases/orders/${order.id}`, { expectedVersion: 1, freightCents: 3000 });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'PURCHASE_ORDER_CONCURRENT_UPDATE']);
    const submitted = await send('admin-1', 'POST', `/api/purchases/orders/${order.id}/submit`, {});
    expect(data(submitted)).toMatchObject({ order: { status: 'aguardando_aprovacao' }, approvalRequired: true, differentApproverRequired: true });
    const preview = data(await send('admin-1', 'GET', `/api/purchases/orders/${order.id}/preview`));
    expect(preview).toMatchObject({ canApprove: false, differentApproverRequired: true });
    const self = await send('admin-1', 'POST', `/api/purchases/orders/${order.id}/approve`, { previewHash: preview.previewHash, idempotencyKey: 'aprovacao-http-sintetico-1' });
    expect([self.statusCode, errorCode(self.body)]).toEqual([403, 'PURCHASE_SELF_APPROVAL_FORBIDDEN']);
    const bad = await send('financeiro-1', 'POST', `/api/purchases/orders/${order.id}/approve`, { previewHash: '0'.repeat(64), idempotencyKey: 'aprovacao-http-sintetico-2' });
    expect([bad.statusCode, errorCode(bad.body)]).toEqual([409, 'PURCHASE_ORDER_PREVIEW_STALE']);
    const approved = await send('financeiro-1', 'POST', `/api/purchases/orders/${order.id}/approve`, { previewHash: preview.previewHash, idempotencyKey: 'aprovacao-http-sintetico-3' });
    expect([approved.statusCode, data(approved).order.status, data(approved).order.approvedBy]).toEqual([200, 'aprovado', 'financeiro-1']);
    const timeline = data(await send('leitura-1', 'GET', `/api/purchases/orders/${order.id}/timeline`)).events;
    expect(timeline.map((event: { kind: string }) => event.kind).sort()).toEqual(['alterado', 'aprovado', 'criado', 'enviado']);
    const cancel = await send('atendente-1', 'POST', `/api/purchases/orders/${order.id}/cancel`, { reason: 'Sem verba' });
    expect([cancel.statusCode, errorCode(cancel.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
  });
});

/*
 * FIX-O7 lote A (P-d item 4): nome de quem criou o pedido (`createdByName`) no detalhe e na prévia, para o diálogo de aprovar.
 * Só o nome (nada de e-mail, telefone ou documento); fora do previewHash (trocar o nome da pessoa não vence a prévia).
 */
describe('FIX-O7 (P-d): createdByName no pedido e na prévia', { timeout: 60_000 }, () => {
  it('detalhe e prévia trazem o nome de quem criou, sem e-mail; o nome não entra no previewHash; criador desconhecido → null', async () => {
    const { send, backend } = await buildFixture();
    backend.references.addMember(SCOPE, { id: 'admin-1', name: 'Administradora SINTETICO' });
    const order = data(await send('admin-1', 'POST', '/api/purchases/orders', orderBody())).order;
    expect((await send('admin-1', 'POST', `/api/purchases/orders/${order.id}/submit`, {})).statusCode).toBe(200);

    const detail = data(await send('financeiro-1', 'GET', `/api/purchases/orders/${order.id}`)).order;
    expect(detail).toMatchObject({ createdBy: 'admin-1', createdByName: 'Administradora SINTETICO' });
    const preview = data(await send('financeiro-1', 'GET', `/api/purchases/orders/${order.id}/preview`));
    expect(preview.order).toMatchObject({ createdBy: 'admin-1', createdByName: 'Administradora SINTETICO' });
    expect(preview.createdByName).toBe('Administradora SINTETICO');
    expect(JSON.stringify({ detail, preview })).not.toMatch(/@|email|e-mail|phone|telefone|document/iu);

    // A pessoa troca de nome: a prévia mostra o nome novo e o hash continua o mesmo (o nome não é o que se aprova).
    backend.references.addMember(SCOPE, { id: 'admin-1', name: 'Administradora Renomeada SINTETICO' });
    const again = data(await send('financeiro-1', 'GET', `/api/purchases/orders/${order.id}/preview`));
    expect([again.order.createdByName, again.previewHash]).toEqual(['Administradora Renomeada SINTETICO', preview.previewHash]);
    const approved = await send('financeiro-1', 'POST', `/api/purchases/orders/${order.id}/approve`, { previewHash: preview.previewHash, idempotencyKey: 'aprovacao-nome-sintetico-01' });
    expect(approved.statusCode).toBe(200);

    // Quem criou não é membro conhecido (nem nome): null, nunca o id no lugar do nome.
    const unknown = data(await send('atendente-1', 'POST', '/api/purchases/orders', orderBody({ idempotencyKey: 'pedido-nome-sintetico-0002' }))).order;
    expect(data(await send('financeiro-1', 'GET', `/api/purchases/orders/${unknown.id}`)).order.createdByName).toBeNull();
    // Membro de OUTRA empresa com o mesmo id não empresta o nome.
    backend.references.addMember(PURCHASE_OTHER_SCOPE, { id: 'atendente-1', name: 'Pessoa da B SINTETICO' });
    expect(data(await send('financeiro-1', 'GET', `/api/purchases/orders/${unknown.id}`)).order.createdByName).toBeNull();
  });
});

describe('F5-C1: /api/purchases/quotations', { timeout: 60_000 }, () => {
  it('cria, registra propostas, compara e escolhe (um pedido por fornecedor); repetir a escolha devolve os mesmos', async () => {
    const { send } = await buildFixture();
    const created = await send('atendente-1', 'POST', '/api/purchases/quotations', {
      idempotencyKey: 'cotacao-http-sintetico-01', items: [{ productId: P.productA, qtyMilli: 1000 }, { productId: P.productB, qtyMilli: 2000 }],
      supplierPartyIds: [P.supplierA, P.supplierB], dueOn: '2027-03-20',
    });
    expect(created.statusCode, created.body).toBe(201);
    const quotation = data(created).quotation;
    const proposalA = await send('atendente-1', 'POST', `/api/purchases/quotations/${quotation.id}/proposals`, {
      supplierPartyId: P.supplierA, lines: [{ productId: P.productA, unitPriceCents: 100, leadTimeDays: 3 }, { productId: P.productB, unitPriceCents: 300, leadTimeDays: 3 }], terms: null,
    });
    expect(proposalA.statusCode, proposalA.body).toBe(200);
    await send('atendente-1', 'POST', `/api/purchases/quotations/${quotation.id}/proposals`, {
      supplierPartyId: P.supplierB, lines: [{ productId: P.productA, unitPriceCents: 120, leadTimeDays: 1 }, { productId: P.productB, unitPriceCents: 250, leadTimeDays: 1 }], terms: '28 dias',
    });
    const comparison = data(await send('leitura-1', 'GET', `/api/purchases/quotations/${quotation.id}/comparison`)).comparison;
    expect(comparison.items.map((item: { bestSupplierPartyId: string }) => item.bestSupplierPartyId)).toEqual([P.supplierA, P.supplierB]);
    const body = { idempotencyKey: 'escolha-http-sintetico-01', locationId: P.location,
      choice: [{ productId: P.productA, supplierPartyId: P.supplierA }, { productId: P.productB, supplierPartyId: P.supplierB }] };
    const chosen = await send('atendente-1', 'POST', `/api/purchases/quotations/${quotation.id}/choose`, body);
    expect(chosen.statusCode, chosen.body).toBe(201);
    expect(data(chosen).orders.map((order: { supplierPartyId: string; totalCents: number }) => [order.supplierPartyId, order.totalCents]))
      .toEqual([[P.supplierA, 100], [P.supplierB, 500]]);
    const again = await send('atendente-1', 'POST', `/api/purchases/quotations/${quotation.id}/choose`, body);
    expect([again.statusCode, data(again).replayed]).toEqual([200, true]);
    expect(data(await send('leitura-1', 'GET', `/api/purchases/quotations/${quotation.id}`)).quotation.status).toBe('concluida');
    expect((await send('leitura-1', 'POST', `/api/purchases/quotations/${quotation.id}/cancel`, { reason: 'x' })).statusCode).toBe(403);
  });
});
