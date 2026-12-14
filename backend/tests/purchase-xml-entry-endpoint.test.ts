import { afterEach, describe, expect, it, vi } from 'vitest';

import { purchaseXmlEntryRouteAccess } from '../api/src/access-control/route-inventory/f5-entrada-xml.js';
import { EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { BUYER_APPROVER, accessWith } from './helpers/purchase-fixtures.js';
import { STOCKKEEPER } from './helpers/purchase-receipt-fixtures.js';
import { KEY_3_ITENS, P, XP, xmlEntryFixture } from './helpers/purchase-xml-entry-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * F5-C3: API da entrada por XML no app de teste sem banco (recebimento + razão + notas em memória; o Postgres real está em
 * f5-entrada-por-xml.integration.test.ts). Pipeline: sessão (JWT) → empresa da sessão → RBAC → perfil (403 ANTES do corpo)
 * → zod (400) → serviço numa transação com a trilha. Desde a junção da onda 4 o plugin vem da opção `purchaseXmlEntry` do
 * buildTestApp (nenhuma asserção mudou). Dados SINTETICOS.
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
  const f = xmlEntryFixture();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  // Junção F5 onda 4: o plugin vem do app de teste (opção `purchaseXmlEntry`), com as dependências deste teste.
  const context = await buildTestApp({}, { ...accessTestMemberData(), purchaseXmlEntry: { backend: f.xmlBackend, audit } });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const access = ACCESS[request.actor?.id ?? ''];
    if (!access) throw new Error(`perfil de teste ausente para ${request.actor?.id ?? ''}`);
    return access;
  });
  const transaction = vi.spyOn(f.xmlBackend, 'transaction');
  fixtures.push({ close: () => context.close() });
  const send = (actor: string, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { ...f, app: context.app, events, send, transaction };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F5-C3: inventário de acesso das rotas da entrada por XML', { timeout: 60_000 }, () => {
  it('toda rota do plugin tem decisão no fragmento f5-entrada-xml (e vice-versa) com a ação certa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(purchaseXmlEntryRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/purchases/xml-entries'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual(['GET /api/purchases/xml-entries/:receivedDocumentId', 'POST /api/purchases/xml-entries', 'POST /api/purchases/xml-entries/preview']);
    expect(purchaseXmlEntryRouteAccess.routes['POST /api/purchases/xml-entries']).toMatchObject({ checks: [['purchases', 'create']] });
    expect(purchaseXmlEntryRouteAccess.routes['POST /api/purchases/xml-entries/preview']).toMatchObject({ checks: [['purchases', 'create']] });
    expect(purchaseXmlEntryRouteAccess.routes['GET /api/purchases/xml-entries/:receivedDocumentId']).toMatchObject({ checks: [['purchases', 'view']] });
  });

  it('perfil sem purchases recebe 403 antes de ler o corpo (nenhuma transação aberta)', async () => {
    const { send, transaction } = await buildFixture({ empty: true });
    for (const route of Object.keys(purchaseXmlEntryRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(':receivedDocumentId', XP.docThree);
      const response = await send('atendente-1', method, url, method === 'GET' ? undefined : { qualquer: 'coisa' });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
    expect(transaction).not.toHaveBeenCalled();
  });

  it('perfil de estoque (sem compras) e leitura de compras não dão entrada', async () => {
    const { send, transaction } = await buildFixture();
    expect((await send('contador-1', 'POST', '/api/purchases/xml-entries/preview', { qualquer: 'coisa' })).statusCode).toBe(403);
    const created = await send('leitura-1', 'POST', '/api/purchases/xml-entries', { qualquer: 'coisa' });
    expect(created.statusCode).toBe(403);
    expect(errorCode(created.body)).toMatch(/^(ACCESS_ACTION_DENIED|AUTH_PERMISSION_DENIED)$/u);
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe('F5-C3: /api/purchases/xml-entries', { timeout: 60_000 }, () => {
  it('fluxo pela API: prévia (200), confirmação (201), repetição (200), outra chave (409) e a situação da nota', async () => {
    const f = await buildFixture();
    const preview = await f.send('atendente-1', 'POST', '/api/purchases/xml-entries/preview', { receivedDocumentId: XP.docThree, locationId: P.location });
    expect(preview.statusCode, preview.body).toBe(200);
    const shown = data(preview).preview;
    expect(shown).toMatchObject({ readyToConfirm: true, totals: { totalCostCents: 4570 }, document: { accessKey: KEY_3_ITENS } });
    const body = { receivedDocumentId: XP.docThree, locationId: P.location, previewHash: shown.previewHash, idempotencyKey: 'entrada-xml-http-sintetico-0001' };
    const confirmed = await f.send('atendente-1', 'POST', '/api/purchases/xml-entries', body);
    expect(confirmed.statusCode, confirmed.body).toBe(201);
    expect(data(confirmed)).toMatchObject({ replayed: false, receiptId: shown.receiptId, receipt: { source: 'xml', status: 'confirmado' } });
    const replay = await f.send('atendente-1', 'POST', '/api/purchases/xml-entries', body);
    expect(replay.statusCode).toBe(200);
    expect(data(replay)).toMatchObject({ replayed: true, receiptId: shown.receiptId });
    const again = await f.send('atendente-1', 'POST', '/api/purchases/xml-entries', { ...body, idempotencyKey: 'entrada-xml-http-sintetico-0002' });
    expect(again.statusCode).toBe(409);
    expect(errorCode(again.body)).toBe('PURCHASE_XML_ALREADY_ENTERED');
    const status = await f.send('leitura-1', 'GET', `/api/purchases/xml-entries/${XP.docThree}`);
    expect(status.statusCode).toBe(200);
    expect(data(status).status).toMatchObject({ entered: true, enteredBy: 'entrada_xml', receiptId: shown.receiptId });
    expect(f.events.map((event) => event.action)).toContain('purchases.xml_entry.confirm');
  });

  it('nota de outra empresa → 404 igual ao inexistente; corpo fora do formato → 400 (fração em milésimos, campo a mais)', async () => {
    const f = await buildFixture();
    const other = await f.send('atendente-1', 'POST', '/api/purchases/xml-entries/preview', { receivedDocumentId: XP.docOther, locationId: P.location });
    expect(other.statusCode).toBe(404);
    expect(errorCode(other.body)).toBe('PURCHASE_XML_DOCUMENT_NOT_FOUND');
    const missing = await f.send('leitura-1', 'GET', '/api/purchases/xml-entries/e0000000-0000-4000-8000-0000000000ff');
    expect(missing.statusCode).toBe(404);
    const fraction = await f.send('atendente-1', 'POST', '/api/purchases/xml-entries/preview', {
      receivedDocumentId: XP.docThree, locationId: P.location, choices: [{ xmlItem: 1, productId: P.productA, conversionFactor4: 1.5 }],
    });
    expect(fraction.statusCode).toBe(400);
    const extra = await f.send('atendente-1', 'POST', '/api/purchases/xml-entries/preview', { receivedDocumentId: XP.docThree, locationId: P.location, outro: 1 });
    expect(extra.statusCode).toBe(400);
  });
});
