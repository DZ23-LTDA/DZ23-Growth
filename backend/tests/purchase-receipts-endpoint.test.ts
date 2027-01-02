import { afterEach, describe, expect, it, vi } from 'vitest';

import { purchaseReceiptsRouteAccess } from '../api/src/access-control/route-inventory/f5-recebimentos.js';
import { EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { BUYER_APPROVER, OWN_ONLY_BUYER, P, accessWith } from './helpers/purchase-fixtures.js';
import { STOCKKEEPER, lineFrom, newKey, receiptFixture } from './helpers/purchase-receipt-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * F5-C2: API do recebimento no app de teste sem banco (compras + razão em memória; o Postgres real está em
 * f5-recebimentos.integration.test.ts). Pipeline: sessão (JWT) → empresa da sessão → RBAC → perfil (403 ANTES do corpo)
 * → zod (400) → serviço numa transação com a trilha. Até a junção da onda 3, o teste registra o plugin no app de teste
 * (depois: opção `purchaseReceipts` do buildTestApp; nenhuma asserção muda). Dados SINTETICOS.
 */
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const ACCESS: Record<string, EffectiveAccess> = {
  'dono-1': OWNER,
  'admin-1': BUYER_APPROVER,
  'atendente-1': STOCKKEEPER,
  'vendedor-1': OWN_ONLY_BUYER,
  'leitura-1': accessWith(['view']),
  'contador-1': { ...EMPTY_ACCESS, grants: [{ resource: 'inventory', actions: ['view', 'create', 'edit'], ownOnly: false }] },
};

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean } = {}) {
  const f = receiptFixture();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  // Junção O3: o app de teste registra as rotas da C2 pela opção `purchaseReceipts`.
  const context = await buildTestApp({}, { ...accessTestMemberData(), purchaseReceipts: { backend: f.backend, audit, now: f.now } });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const access = ACCESS[request.actor?.id ?? ''];
    if (!access) throw new Error(`perfil de teste ausente para ${request.actor?.id ?? ''}`);
    return access;
  });
  const transaction = vi.spyOn(f.backend, 'transaction');
  fixtures.push({ close: () => context.close() });
  const send = (actor: string, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { ...f, app: context.app, events, send, transaction };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const order10 = { supplierPartyId: P.supplierA, locationId: P.location, freightCents: 1000, lines: [{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }] };

describe('F5-C2: inventário de acesso das rotas do recebimento', { timeout: 60_000 }, () => {
  it('toda rota do plugin tem decisão no fragmento f5-recebimentos (e vice-versa) com a ação certa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(purchaseReceiptsRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/purchases/receipts'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual([
      'GET /api/purchases/receipts', 'GET /api/purchases/receipts/:id', 'GET /api/purchases/receipts/:id/preview', 'POST /api/purchases/receipts',
      'POST /api/purchases/receipts/:id/cancel', 'POST /api/purchases/receipts/:id/confirm', 'PUT /api/purchases/receipts/:id/lines',
    ]);
    expect(purchaseReceiptsRouteAccess.routes['POST /api/purchases/receipts']).toMatchObject({ checks: [['purchases', 'create']] });
    expect(purchaseReceiptsRouteAccess.routes['PUT /api/purchases/receipts/:id/lines']).toMatchObject({ checks: [['purchases', 'edit']] });
    expect(purchaseReceiptsRouteAccess.routes['POST /api/purchases/receipts/:id/confirm']).toMatchObject({ checks: [['purchases', 'edit']] });
    expect(purchaseReceiptsRouteAccess.routes['POST /api/purchases/receipts/:id/cancel']).toMatchObject({ checks: [['purchases', 'delete']] });
  });

  it('perfil sem purchases recebe 403 antes de ler o corpo (nenhuma transação aberta)', async () => {
    const { send, transaction } = await buildFixture({ empty: true });
    for (const route of Object.keys(purchaseReceiptsRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(':id', '00000000-0000-4000-8000-000000000001');
      const response = await send('atendente-1', method, url, method === 'GET' ? undefined : { qualquer: 'coisa' });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
    expect(transaction).not.toHaveBeenCalled();
  });

  it('perfil com outro recurso (estoque) também recebe 403; leitura não cria nem confere', async () => {
    const { send } = await buildFixture();
    expect((await send('contador-1', 'GET', '/api/purchases/receipts')).statusCode).toBe(403);
    const created = await send('leitura-1', 'POST', '/api/purchases/receipts', { qualquer: 'coisa' });
    expect(created.statusCode).toBe(403);
    expect(errorCode(created.body)).toMatch(/^(ACCESS_ACTION_DENIED|AUTH_PERMISSION_DENIED)$/u);
    const lines = await send('leitura-1', 'PUT', '/api/purchases/receipts/00000000-0000-4000-8000-000000000001/lines', { qualquer: 'coisa' });
    expect(lines.statusCode).toBe(403);
  });
});

describe('F5-C2: /api/purchases/receipts', { timeout: 60_000 }, () => {
  it('fluxo completo pela API: inicia (201/200/409), confere, prévia, confirma (estoque com custo) e o pedido fica recebido', async () => {
    const f = await buildFixture();
    await f.stockIn(P.productA, 10_000, 10_000);
    const order = await f.approvedOrder(order10);
    const start = { idempotencyKey: 'recebimento-http-sintetico-0001', purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location };
    const created = await f.send('atendente-1', 'POST', '/api/purchases/receipts', start);
    expect(created.statusCode, created.body).toBe(201);
    const receipt = data(created).receipt;
    expect(receipt).toMatchObject({ status: 'rascunho', header: { freightCents: 1000 } });
    expect(receipt).not.toHaveProperty('idempotencyKey');
    const again = await f.send('atendente-1', 'POST', '/api/purchases/receipts', start);
    expect([again.statusCode, data(again).receipt.id, data(again).replayed]).toEqual([200, receipt.id, true]);
    const conflict = await f.send('atendente-1', 'POST', '/api/purchases/receipts', { ...start, locationId: P.unitLocation });
    expect([conflict.statusCode, errorCode(conflict.body)]).toEqual([409, 'PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT']);
    const unknown = await f.send('atendente-1', 'POST', '/api/purchases/receipts', { ...start, extra: 1 });
    expect(unknown.statusCode).toBe(400);

    const lines = await f.send('atendente-1', 'PUT', `/api/purchases/receipts/${receipt.id}/lines`, { expectedVersion: 1, lines: [lineFrom(order.lines[0]!, 10_000)] });
    expect(lines.statusCode, lines.body).toBe(200);
    expect(data(lines).receipt).toMatchObject({ status: 'em_conferencia', totalCostCents: 13_000, divergences: [] });
    const badQty = await f.send('atendente-1', 'PUT', `/api/purchases/receipts/${receipt.id}/lines`, { expectedVersion: 2, lines: [{ ...lineFrom(order.lines[0]!, 10_000), qtyMilli: 1.5 }] });
    expect(badQty.statusCode).toBe(400);
    // Os dados da nota de papel: o formato é conferido na entrada, e o crédito não vem de quem envia.
    const invoiced = (invoice: unknown, invoiceTax: unknown) => f.send('atendente-1', 'PUT', `/api/purchases/receipts/${receipt.id}/lines`, {
      expectedVersion: 2, invoice, lines: [{ ...lineFrom(order.lines[0]!, 10_000), invoiceTax }] });
    const nota = { issuedOn: '2026-12-01', supplierRegime: 'normal' };
    expect((await invoiced({ ...nota, supplierRegime: 'outro' }, { icmsCents: 100, pisCofinsTaxed: true, ownUse: false })).statusCode).toBe(400);
    expect((await invoiced(nota, { icmsCents: -1, pisCofinsTaxed: true, ownUse: false })).statusCode).toBe(400);
    expect((await invoiced(nota, { icmsCents: 100, pisCofinsTaxed: true, ownUse: false, credits: { icmsCents: 99_999 } })).statusCode).toBe(400);
    expect((await invoiced(nota, { icmsCents: 99_999_999, pisCofinsTaxed: true, ownUse: false })).statusCode).toBe(422);
    expect((await invoiced(nota, { icmsCents: 100, pisCofinsTaxed: true })).statusCode).toBe(400);

    const preview = await f.send('atendente-1', 'GET', `/api/purchases/receipts/${receipt.id}/preview`);
    expect(preview.statusCode).toBe(200);
    expect(data(preview)).toMatchObject({ costVisible: true, stockEffects: [{ qtyMilli: 10_000, valueCents: 13_000, estimatedAverageCost: '11.5000' }] });
    const confirm = { previewHash: data(preview).previewHash, idempotencyKey: 'confirmacao-http-sintetico-01', acceptedDivergenceIds: [] };
    const confirmed = await f.send('atendente-1', 'POST', `/api/purchases/receipts/${receipt.id}/confirm`, confirm);
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(data(confirmed)).toMatchObject({ replayed: false, orderStatus: 'recebido', receipt: { status: 'confirmado' },
      movements: [{ qtyMilli: 10_000, valueCents: 13_000, averageUnitCost: '11.5000' }] });
    const replay = await f.send('atendente-1', 'POST', `/api/purchases/receipts/${receipt.id}/confirm`, confirm);
    expect([replay.statusCode, data(replay).replayed]).toEqual([200, true]);
    // Uma entrada do recebimento (o saldo inicial do cenário é outra entrada, fora do recebimento).
    expect(f.ledgerRepository.movements({ tenantId: 'tenant_1', companyId: 'company-1' }).filter((row) => row.effectKey?.startsWith(`purchase-receipt:${receipt.id}:`))).toHaveLength(1);

    const read = await f.send('leitura-1', 'GET', `/api/purchases/receipts/${receipt.id}`);
    expect([read.statusCode, data(read).receipt.status]).toEqual([200, 'confirmado']);
    const list = await f.send('leitura-1', 'GET', `/api/purchases/receipts?purchaseOrderId=${order.id}&status=confirmado`);
    expect([list.statusCode, data(list).total]).toEqual([200, 1]);
    const cancel = await f.send('admin-1', 'POST', `/api/purchases/receipts/${receipt.id}/cancel`, { reason: 'Tarde demais SINTETICO' });
    expect([cancel.statusCode, errorCode(cancel.body)]).toEqual([409, 'PURCHASE_RECEIPT_STATUS_INVALID']);
    expect(f.events.map((event) => event.action)).toEqual(expect.arrayContaining(['purchases.receipt.create', 'purchases.receipt.lines', 'purchases.receipt.confirm']));
  });

  it('divergência: estoquista recebe 409 com a lista; aceitar sem approve → 403; quem aprova aceita', async () => {
    const f = await buildFixture();
    const order = await f.approvedOrder(order10);
    const created = await f.send('atendente-1', 'POST', '/api/purchases/receipts', { idempotencyKey: newKey('rec'), purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location });
    const id = data(created).receipt.id;
    const conferred = await f.send('atendente-1', 'PUT', `/api/purchases/receipts/${id}/lines`, { expectedVersion: 1, lines: [lineFrom(order.lines[0]!, 12_000)] });
    const divergenceIds = data(conferred).receipt.divergences.map((item: { id: string }) => item.id);
    expect(divergenceIds).toHaveLength(1);
    const previewHash = data(await f.send('atendente-1', 'GET', `/api/purchases/receipts/${id}/preview`)).previewHash;
    const refused = await f.send('atendente-1', 'POST', `/api/purchases/receipts/${id}/confirm`, { previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    expect([refused.statusCode, errorCode(refused.body)]).toEqual([409, 'PURCHASE_DIVERGENCE_NOT_ACCEPTED']);
    expect(JSON.parse(refused.body).error.details.divergences).toEqual([expect.objectContaining({ id: divergenceIds[0], kind: 'quantidade_a_mais' })]);
    const denied = await f.send('atendente-1', 'POST', `/api/purchases/receipts/${id}/confirm`, { previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: divergenceIds });
    expect([denied.statusCode, errorCode(denied.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    const accepted = await f.send('admin-1', 'POST', `/api/purchases/receipts/${id}/confirm`, { previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: divergenceIds });
    expect([accepted.statusCode, data(accepted).receipt.divergences[0].acceptedBy]).toEqual([200, 'admin-1']);
  });

  it('recebimento ou pedido fora do alcance → 404 igual ao inexistente; prévia velha → 409', async () => {
    const f = await buildFixture();
    const order = await f.approvedOrder(order10);
    const missingOrder = await f.send('atendente-1', 'POST', '/api/purchases/receipts', { idempotencyKey: newKey('rec'), purchaseOrderId: '00000000-0000-4000-8000-0000000000ff', supplierPartyId: P.supplierA, locationId: P.location });
    expect([missingOrder.statusCode, errorCode(missingOrder.body)]).toEqual([404, 'PURCHASE_ORDER_NOT_FOUND']);
    const ownOnly = await f.send('vendedor-1', 'POST', '/api/purchases/receipts', { idempotencyKey: newKey('rec'), purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location });
    expect([ownOnly.statusCode, errorCode(ownOnly.body)]).toEqual([404, 'PURCHASE_ORDER_NOT_FOUND']);
    const created = await f.send('atendente-1', 'POST', '/api/purchases/receipts', { idempotencyKey: newKey('rec'), purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location });
    const id = data(created).receipt.id;
    for (const [method, url] of [['GET', `/api/purchases/receipts/${id}`], ['GET', `/api/purchases/receipts/${id}/preview`], ['GET', '/api/purchases/receipts/00000000-0000-4000-8000-0000000000ee']] as const) {
      const response = await f.send('vendedor-1', method, url);
      expect([response.statusCode, errorCode(response.body)], url).toEqual([404, 'PURCHASE_RECEIPT_NOT_FOUND']);
    }
    await f.send('atendente-1', 'PUT', `/api/purchases/receipts/${id}/lines`, { expectedVersion: 1, lines: [lineFrom(order.lines[0]!, 1_000)] });
    const old = data(await f.send('atendente-1', 'GET', `/api/purchases/receipts/${id}/preview`)).previewHash;
    await f.send('atendente-1', 'PUT', `/api/purchases/receipts/${id}/lines`, { expectedVersion: 2, lines: [lineFrom(order.lines[0]!, 2_000)] });
    const stale = await f.send('atendente-1', 'POST', `/api/purchases/receipts/${id}/confirm`, { previewHash: old, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'PURCHASE_RECEIPT_PREVIEW_STALE']);
    const cancelled = await f.send('admin-1', 'POST', `/api/purchases/receipts/${id}/cancel`, { reason: 'Conferência errada SINTETICO' });
    expect([cancelled.statusCode, data(cancelled).receipt.status]).toEqual([200, 'cancelado']);
  });
});
