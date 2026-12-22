import { afterEach, describe, expect, it, vi } from 'vitest';

import { purchaseReturnsRouteAccess } from '../api/src/access-control/route-inventory/f5-devolucao-compra.js';
import { purchaseReturnsRouteSchemas } from '../api/src/plugins/purchases-returns.js';
import { EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { APPROVER, BUYER, BUYER_APPROVER, OWN_ONLY_BUYER, P, accessWith } from './helpers/purchase-fixtures.js';
import { returnFixture } from './helpers/purchase-return-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * F5-C5: API da devolução de compra no app de teste sem banco (recebimento + razão em memória; o Postgres real está em
 * f5-devolucao-compra.integration.test.ts). Pipeline: sessão (JWT) → empresa da sessão → RBAC → perfil (403 ANTES do corpo e
 * de qualquer transação) → zod (400) → serviço numa transação com a trilha. Desde a junção da onda 6, o backend do cenário entra
 * pela opção `purchaseReturns` do buildTestApp (antes o teste registrava o plugin à mão; nenhuma asserção mudou). Dados SINTETICOS.
 */
const ACCESS: Record<string, EffectiveAccess> = {
  'admin-1': BUYER_APPROVER,
  'financeiro-1': APPROVER,
  'atendente-1': BUYER,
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
  const f = returnFixture();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, { ...accessTestMemberData(), purchaseReturns: { backend: f.returnsBackend, audit, now: f.now } });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const access = ACCESS[request.actor?.id ?? ''];
    if (!access) throw new Error(`perfil de teste ausente para ${request.actor?.id ?? ''}`);
    return access;
  });
  const transaction = vi.spyOn(f.returnsBackend, 'transaction');
  fixtures.push({ close: () => context.close() });
  const send = (actor: string, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { ...f, app: context.app, events, send, transaction };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F5-C5: inventário de acesso das rotas da devolução de compra', { timeout: 60_000 }, () => {
  it('toda rota do plugin tem decisão no fragmento f5-devolucao-compra (e vice-versa) com a ação certa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(purchaseReturnsRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/purchases/returns'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual(['GET /api/purchases/returns', 'GET /api/purchases/returns/:id', 'POST /api/purchases/returns', 'POST /api/purchases/returns/preview']);
    expect(purchaseReturnsRouteAccess.routes['POST /api/purchases/returns']).toMatchObject({ checks: [['purchases', 'approve']] });
    expect(purchaseReturnsRouteAccess.routes['POST /api/purchases/returns/preview']).toMatchObject({ checks: [['purchases', 'view']] });
    expect(purchaseReturnsRouteAccess.routes['GET /api/purchases/returns']).toMatchObject({ checks: [['purchases', 'view']] });
  });

  it('o 404 da prévia documenta só o recebimento (um código, sem a cláusula da chave); o da confirmação mantém os dois', async () => {
    // FIX-O6 C-15: a prévia não tem chave de envio; o contrato (OpenAPI) não pode citar PURCHASE_RETURN_NOT_FOUND nela.
    // Os schemas são a fonte do OpenAPI (e o que o app registra: `schema: schemas.preview` / `schemas.confirm`).
    const preview = purchaseReturnsRouteSchemas.preview.response[404];
    expect([...preview.properties.error.properties.code.enum]).toEqual(['PURCHASE_RETURN_RECEIPT_NOT_FOUND']);
    expect(preview.description).not.toContain('chave');
    const confirm = purchaseReturnsRouteSchemas.confirm.response[404];
    expect([...confirm.properties.error.properties.code.enum]).toEqual(['PURCHASE_RETURN_RECEIPT_NOT_FOUND', 'PURCHASE_RETURN_NOT_FOUND']);
    expect(confirm.description).toContain('chave');
  });

  it('perfil sem purchases recebe 403 antes de ler o corpo (nenhuma transação aberta)', async () => {
    const { send, transaction } = await buildFixture({ empty: true });
    for (const route of Object.keys(purchaseReturnsRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(':id', '00000000-0000-4000-8000-000000000001');
      const response = await send('admin-1', method, url, method === 'GET' ? undefined : { qualquer: 'coisa' });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
    expect(transaction).not.toHaveBeenCalled();
  });

  it('estoque sem compras → 403; quem compra mas não aprova não devolve (403 antes do corpo)', async () => {
    const { send, transaction } = await buildFixture();
    expect((await send('contador-1', 'GET', '/api/purchases/returns')).statusCode).toBe(403);
    const denied = await send('atendente-1', 'POST', '/api/purchases/returns', { qualquer: 'coisa' });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toMatch(/^(ACCESS_ACTION_DENIED|AUTH_PERMISSION_DENIED)$/u);
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe('F5-C5: /api/purchases/returns', { timeout: 60_000 }, () => {
  it('fluxo completo pela API: prévia (valor estimado e nota fiscal pendente), confirma (201), repete (200), conflito (409), lê e lista', async () => {
    const f = await buildFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 5_000 }];
    const preview = await f.send('leitura-1', 'POST', '/api/purchases/returns/preview', { receiptId: receipt.id, lines });
    expect(preview.statusCode, preview.body).toBe(200);
    const shown = data(preview);
    expect(shown).toMatchObject({ estimatedValueCents: 6000, fiscalNote: { status: 'pendente_fase_futura', available: false }, finance: { financeWired: false } });
    const body = { receiptId: receipt.id, lines, previewHash: shown.previewHash, idempotencyKey: 'devolucao-http-sintetico-0001', reason: 'Mercadoria avariada SINTETICO' };
    const created = await f.send('financeiro-1', 'POST', '/api/purchases/returns', body);
    expect(created.statusCode, created.body).toBe(201);
    const purchaseReturn = data(created).purchaseReturn;
    expect(purchaseReturn).toMatchObject({ status: 'confirmada', valueCents: 6000, reason: 'Mercadoria avariada SINTETICO', financeOutcome: 'sem_financeiro' });
    expect(purchaseReturn).not.toHaveProperty('idempotencyKey');
    expect(purchaseReturn).not.toHaveProperty('requestFingerprint');
    const again = await f.send('financeiro-1', 'POST', '/api/purchases/returns', body);
    expect([again.statusCode, data(again).purchaseReturn.id, data(again).replayed]).toEqual([200, purchaseReturn.id, true]);
    const conflict = await f.send('financeiro-1', 'POST', '/api/purchases/returns', { ...body, reason: 'Outro motivo SINTETICO' });
    expect([conflict.statusCode, errorCode(conflict.body)]).toEqual([409, 'PURCHASE_RETURN_IDEMPOTENCY_CONFLICT']);
    const fetched = await f.send('leitura-1', 'GET', `/api/purchases/returns/${purchaseReturn.id}`);
    expect([fetched.statusCode, data(fetched).purchaseReturn.id]).toEqual([200, purchaseReturn.id]);
    const listed = await f.send('leitura-1', 'GET', `/api/purchases/returns?receiptId=${receipt.id}`);
    expect(data(listed)).toMatchObject({ total: 1, items: [{ id: purchaseReturn.id }] });
    expect(f.events.map((event) => event.action)).toContain('purchases.return.confirm');
  });

  it('corpo fora do formato → 400 (fração em milésimos, campo desconhecido, id inválido); mais que o recebido → 422; prévia velha → 409', async () => {
    const f = await buildFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const line = { receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 };
    for (const payload of [{ receiptId: receipt.id, lines: [{ ...line, qtyMilli: 1.5 }] }, { receiptId: receipt.id, lines: [line], extra: 1 }, { receiptId: 'x', lines: [line] },
      { receiptId: receipt.id, lines: [] }]) {
      const response = await f.send('admin-1', 'POST', '/api/purchases/returns/preview', payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const over = await f.send('admin-1', 'POST', '/api/purchases/returns/preview', { receiptId: receipt.id, lines: [{ ...line, qtyMilli: 10_001 }] });
    expect([over.statusCode, errorCode(over.body)]).toEqual([422, 'PURCHASE_RETURN_EXCEEDS_RECEIVED']);
    const stale = await f.send('admin-1', 'POST', '/api/purchases/returns', { receiptId: receipt.id, lines: [line], previewHash: 'a'.repeat(64), idempotencyKey: 'devolucao-http-sintetico-0002' });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'PURCHASE_RETURN_PREVIEW_STALE']);
  });

  it('recebimento fora do alcance ("só os seus") e devolução inexistente → 404 iguais ao inexistente', async () => {
    const f = await buildFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }];
    const hidden = await f.send('vendedor-1', 'POST', '/api/purchases/returns/preview', { receiptId: receipt.id, lines });
    const missing = await f.send('vendedor-1', 'POST', '/api/purchases/returns/preview', { receiptId: '00000000-0000-4000-8000-00000000dead', lines });
    expect([hidden.statusCode, errorCode(hidden.body)]).toEqual([404, 'PURCHASE_RETURN_RECEIPT_NOT_FOUND']);
    expect(JSON.parse(hidden.body).error.message).toBe(JSON.parse(missing.body).error.message);
    const none = await f.send('leitura-1', 'GET', '/api/purchases/returns/00000000-0000-4000-8000-00000000dead');
    expect([none.statusCode, errorCode(none.body)]).toEqual([404, 'PURCHASE_RETURN_NOT_FOUND']);
  });
});
