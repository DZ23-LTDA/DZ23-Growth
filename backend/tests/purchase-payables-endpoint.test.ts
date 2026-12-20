import { afterEach, describe, expect, it, vi } from 'vitest';

import { purchasePayablesRouteAccess } from '../api/src/access-control/route-inventory/f5-compra-a-pagar.js';
import { EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { BUYER_APPROVER, P, accessWith } from './helpers/purchase-fixtures.js';
import { payableFixture } from './helpers/purchase-payable-fixtures.js';
import { STOCKKEEPER, newKey } from './helpers/purchase-receipt-fixtures.js';
import { XP } from './helpers/purchase-xml-entry-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * F5-C4: API da conta a pagar do recebimento e do custo de compra no app de teste sem banco (memória; o Postgres real está em
 * f5-compra-a-pagar.integration.test.ts). Pipeline: sessão → empresa → RBAC → perfil (403 ANTES do corpo e de qualquer
 * transação) → zod (400) → serviço. Desde a junção da onda 5, o app de teste registra as rotas pela opção
 * `purchasePayables` do buildTestApp (nenhuma asserção mudou). Dados SINTETICOS.
 */
const ACCESS: Record<string, EffectiveAccess> = {
  'admin-1': BUYER_APPROVER,
  'atendente-1': STOCKKEEPER,
  'leitura-1': accessWith(['view']),
  'contador-1': { ...EMPTY_ACCESS, grants: [{ resource: 'inventory', actions: ['view', 'create', 'edit'], ownOnly: false }] },
};

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean } = {}) {
  const f = await payableFixture();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  // Junção O5: o app de teste registra as rotas da C4 pela opção `purchasePayables`.
  const context = await buildTestApp({}, { ...accessTestMemberData(), purchasePayables: { receiptBackend: f.backend, payablesBackend: f.payablesBackend, entries: f.entries, audit, now: f.now } });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const access = ACCESS[request.actor?.id ?? ''];
    if (!access) throw new Error(`perfil de teste ausente para ${request.actor?.id ?? ''}`);
    return access;
  });
  const transaction = vi.spyOn(f.backend, 'transaction');
  fixtures.push({ close: () => context.close() });
  const send = (actor: string, method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { ...f, app: context.app, events, send, transaction };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F5-C4: rotas da conta a pagar e do custo de compra', { timeout: 60_000 }, () => {
  it('toda rota do plugin tem decisão no fragmento f5-compra-a-pagar (e vice-versa) com a ação certa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(purchasePayablesRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && ['/api/purchases/receipt-note-links', '/api/purchases/receipt-note-dismissals', '/api/purchases/products/purchase-costs', '/api/purchases/costs/alerts'].includes(route.path))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    // FIX-O10B: + a decisão "é outra compra" (purchases.approve).
    expect(declared).toEqual(['GET /api/purchases/costs/alerts', 'GET /api/purchases/products/purchase-costs', 'POST /api/purchases/receipt-note-dismissals',
      'POST /api/purchases/receipt-note-links']);
    expect(purchasePayablesRouteAccess.routes['POST /api/purchases/receipt-note-dismissals']).toMatchObject({ checks: [['purchases', 'approve']] });
    expect(purchasePayablesRouteAccess.routes['POST /api/purchases/receipt-note-links']).toMatchObject({ checks: [['purchases', 'edit']] });
    expect(purchasePayablesRouteAccess.routes['GET /api/purchases/costs/alerts']).toMatchObject({ checks: [['purchases', 'view']] });
  });

  it('perfil sem purchases recebe 403 antes de ler o corpo (nenhuma transação aberta); estoque sem compras também', async () => {
    const { send, transaction } = await buildFixture({ empty: true });
    for (const route of Object.keys(purchasePayablesRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await send('atendente-1', method, method === 'GET' ? `${path}?productIds=${P.productA}` : path, method === 'GET' ? undefined : { qualquer: 'coisa' });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
    expect(transaction).not.toHaveBeenCalled();
    const other = await buildFixture();
    expect((await other.send('contador-1', 'GET', '/api/purchases/costs/alerts')).statusCode).toBe(403);
    expect((await other.send('leitura-1', 'POST', '/api/purchases/receipt-note-links', { qualquer: 'coisa' })).statusCode).toBe(403);
    expect(other.transaction).not.toHaveBeenCalled();
  });

  it('corpo fora do formato → 400; vínculo pela rota: 201 e repetição 200; custos e alertas', async () => {
    const f = await buildFixture();
    expect((await f.send('admin-1', 'POST', '/api/purchases/receipt-note-links', { receiptId: 'x' })).statusCode).toBe(400);
    expect((await f.send('admin-1', 'GET', '/api/purchases/products/purchase-costs?productIds=nao-e-uuid')).statusCode).toBe(400);
    const manual = await f.manualReceipt({ lines: [{ orderLineId: null, productId: P.productA, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 457,
      discountCents: 0, ipiCents: 0, icmsStCents: 0 }] });
    const body = { receiptId: manual.receipt.id, receivedDocumentId: XP.docThree, idempotencyKey: newKey('vinculo') };
    const created = await f.send('admin-1', 'POST', '/api/purchases/receipt-note-links', body);
    expect(created.statusCode).toBe(201);
    expect(data(created)).toMatchObject({ replayed: false, payableDocumentId: manual.receipt.payableDocumentId });
    const replay = await f.send('admin-1', 'POST', '/api/purchases/receipt-note-links', body);
    expect(replay.statusCode).toBe(200);
    expect(data(replay)).toMatchObject({ replayed: true });
    expect(f.events.map((event) => event.action)).toContain('purchases.xml_entry.link');
    const costs = await f.send('admin-1', 'GET', `/api/purchases/products/purchase-costs?productIds=${P.productA},${P.productB}`);
    expect(costs.statusCode).toBe(200);
    expect(data(costs)).toMatchObject({ costVisible: true, items: [{ productId: P.productA, lastPurchaseCostCents: 457 }, { productId: P.productB, lastPurchaseCostCents: null }] });
    const alerts = await f.send('admin-1', 'GET', '/api/purchases/costs/alerts');
    expect(alerts.statusCode).toBe(200);
    expect(data(alerts)).toEqual({ costVisible: true, count: 0, items: [] });
  });
});
