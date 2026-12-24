/**
 * F7-B4 (REQ-F7-042): pedidos das lojas, ligação dos anúncios e a loja (depósito, prazo, ligar e pausar).
 *
 *   GET  /api/marketplaces/orders                    ?state&storeId&cursor&limit      sales: view
 *   GET  /api/marketplaces/orders/:id                pedido e história                 sales: view
 *   POST /api/marketplaces/orders/:id/retry          consulta a loja de novo           sales: edit
 *   POST /api/marketplaces/orders/:id/resolve        { note } sai da atenção           sales: edit
 *   POST /api/marketplaces/orders/:id/payers         { discount, shipping, fee } quem pagou o que a loja não disse   sales: edit
 *   GET  /api/marketplaces/stores                                                      sales: view
 *   PUT  /api/marketplaces/stores                    { marketplace, displayName, locationId, payoutTermDays, salespersonId }   settings: edit
 *   POST /api/marketplaces/stores/:id/activate|pause                                   settings: edit
 *   GET  /api/marketplaces/stores/:id/items          anúncios ligados                  products: view
 *   PUT  /api/marketplaces/stores/:id/items          liga um anúncio a um produto      products: edit
 *
 * O acesso é conferido antes do corpo. São dados da empresa inteira, sem dono: quem só vê "os seus" recebe 403. Outra empresa → 404 igual ao
 * inexistente. Nenhuma rota aqui cria venda na hora: tentar de novo volta à fila.
 *
 * Junção: `app.ts` chama depois de `registerSalesRoutes`.
 */
import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { MarketplaceOrderError } from '../marketplaces/item-mapping.service.js';
import { MARKETPLACE_IDS } from '../marketplaces/marketplace.port.js';
import { ATTENTION_MESSAGES } from '../marketplaces/orders/order-mapper.js';
import { marketplaceRuntimeFromConfig } from '../marketplaces/orders/order-sync.job.js';
import { ORDER_STATES } from '../marketplaces/orders/orders.repository.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentBody, documentQuery, documentParams, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource } from '../access-control/access.types.js';
import type { MarketplaceRuntime } from '../marketplaces/orders/order-sync.job.js';
import type { MarketplaceScope, OrderRecord, StoreRecord } from '../marketplaces/orders/orders.repository.js';

export interface MarketplaceOrdersDependencies {
  services?: () => Pick<MarketplaceRuntime, 'intake' | 'mappings' | 'connections'>;
}

const uuid = z.string().uuid();
const idParams = z.object({ id: uuid });
const listQuery = z.object({ state: z.enum(ORDER_STATES).optional(), storeId: uuid.optional(), cursor: z.string().max(400).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).strict();
const resolveBody = z.object({ note: z.string().trim().min(3).max(500) }).strict();
const cents = z.number().int().min(0).max(99_999_999_999);
const payersBody = z.object({
  discount: z.object({ sellerCents: cents, storeCents: cents }).strict().optional(),
  shipping: z.object({ buyerCents: cents, sellerCents: cents, storeCents: cents }).strict().optional(),
  fee: z.object({ paidBy: z.enum(['vendedor', 'comprador']) }).strict().optional(),
}).strict();
const storeBody = z.object({
  marketplace: z.enum(MARKETPLACE_IDS), displayName: z.string().trim().min(1).max(120), locationId: uuid.nullable(), payoutTermDays: z.number().int().min(0).max(365).default(30), salespersonId: uuid.nullable().default(null),
}).strict();
const reference = z.string().trim().min(1).max(200).nullable().default(null);
const linkBody = z.object({ listingId: reference, variationId: reference, sku: reference, itemId: uuid, variantId: uuid.nullable().default(null) }).strict();

const docs = (summary: string, description: string, body?: z.ZodType) => ({ tags: ['Lojas'], security: [{ bearerAuth: [] }], summary, description, ...(body ? documentBody(body) : {}) });
const write = { rateLimit: { max: 60, timeWindow: '1 minute' } };

function sessionOf(request: FastifyRequest, action: AccessAction): { scope: MarketplaceScope; actorId: string } {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write', { ...scope, scope: 'company' });
  return { scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: actor.id };
}

const guard = (resource: AccessResource, action: AccessAction) => async (request: FastifyRequest): Promise<void> => {
  sessionOf(request, action);
  await requireCompanyWideAccess(request, { resource, action });
};

function orderView(order: OrderRecord) {
  return {
    id: order.id, storeId: order.storeId, storeName: order.storeName, marketplace: order.marketplace, externalId: order.externalId, state: order.state,
    attention: order.attentionCode ? { code: order.attentionCode, message: ATTENTION_MESSAGES[order.attentionCode as keyof typeof ATTENTION_MESSAGES] ?? null, detail: order.attentionDetail } : null,
    notices: order.notices, orderStatus: order.orderStatus, paymentStatus: order.paymentStatus, shippingStatus: order.shippingStatus, currency: order.currency, totalCents: order.totalCents,
    createdAtStore: order.externalCreatedAt, updatedAtStore: order.externalUpdatedAt, paidAt: order.paidAt, saleId: order.salesDocumentId, importedAt: order.importedAt,
    waiting: order.processedSeq < order.signalSeq, lastErrorCode: order.lastErrorCode, resolution: order.resolvedBy ? { note: order.resolutionNote, by: order.resolvedBy, at: order.resolvedAt } : null,
    receivedAt: order.createdAt, updatedAt: order.updatedAt,
  };
}

function storeView(store: StoreRecord) {
  return {
    id: store.id, marketplace: store.marketplace, displayName: store.displayName, status: store.status, locationId: store.locationId, salespersonId: store.salespersonId, payoutTermDays: store.payoutTermDays,
    importFrom: store.importFrom, pausedUntil: store.pausedUntil, lastErrorCode: store.lastErrorCode, reconnect: store.tokenState === 'recusada', webhookPath: `/api/webhooks/marketplaces/${store.id}`,
  };
}

export async function registerMarketplaceOrderRoutes(app: FastifyInstance, dependencies: MarketplaceOrdersDependencies = {}): Promise<void> {
  let runtime: MarketplaceRuntime | undefined;
  const services = dependencies.services ?? (() => (runtime ??= marketplaceRuntimeFromConfig(app.database, app.config, auditSinkOf(app))));
  const id = (request: FastifyRequest) => idParams.parse(request.params).id;

  app.get('/api/marketplaces/orders', { preValidation: guard('sales', 'view'), schema: { ...docs('Pedidos das lojas', 'Filtros: state, storeId, cursor e limit (até 100). Sem dado pessoal do comprador.'), ...documentQuery(listQuery) } }, async (request) => {
    const { state, storeId, cursor, limit } = listQuery.parse(request.query ?? {});
    const page = await services().intake.list(sessionOf(request, 'view').scope, { limit, ...(state ? { state } : {}), ...(storeId ? { storeId } : {}), ...(cursor ? { cursor } : {}) });
    return successResponse({ items: page.items.map(orderView), nextCursor: page.nextCursor }, request.id);
  });

  app.get('/api/marketplaces/orders/:id', { preValidation: guard('sales', 'view'), schema: { ...docs('Pedido da loja', 'Itens, valores e a história do pedido.'), ...documentParams(idParams) } }, async (request) => {
    const found = await services().intake.detail(sessionOf(request, 'view').scope, id(request));
    if (!found) throw new MarketplaceOrderError('MARKETPLACE_ORDER_NOT_FOUND');
    return successResponse({ order: { ...orderView(found.order), snapshot: found.order.snapshot, informedPayers: found.order.informedPayers }, events: found.events }, request.id);
  });

  app.post('/api/marketplaces/orders/:id/retry', { preValidation: guard('sales', 'edit'), config: write, schema: docs('Tenta de novo', 'Volta o pedido à fila: a loja é consultada outra vez.') }, async (request, reply) => {
    const { scope, actorId } = sessionOf(request, 'edit');
    await services().intake.retry(scope, id(request), actorId);
    return reply.code(202).send(successResponse({ queued: true }, request.id));
  });

  app.post('/api/marketplaces/orders/:id/resolve', { preValidation: guard('sales', 'edit'), config: write, schema: docs('Marca como resolvido', 'Corpo { note }. Sai de "precisa de atenção" e só volta se o pedido mudar. Não mexe em venda nem estoque.', resolveBody) }, async (request) => {
    const { scope, actorId } = sessionOf(request, 'edit');
    await services().intake.resolve(scope, id(request), resolveBody.parse(request.body), actorId);
    return successResponse({ resolved: true }, request.id);
  });

  app.post('/api/marketplaces/orders/:id/payers', { preValidation: guard('sales', 'edit'), config: write, schema: docs('Informa quem pagou', 'Quando a loja não diz quem pagou o desconto, o frete ou a tarifa. Corpo em centavos: { discount: { sellerCents, storeCents }, shipping: { buyerCents, sellerCents, storeCents }, fee: { paidBy } }, só com o que falta. O pedido volta à fila.', payersBody) }, async (request, reply) => {
    const { scope, actorId } = sessionOf(request, 'edit');
    const { discount, shipping, fee } = payersBody.parse(request.body);
    await services().intake.informPayers(scope, id(request), { ...(discount ? { discount } : {}), ...(shipping ? { shipping } : {}), ...(fee ? { fee } : {}) }, actorId);
    return reply.code(202).send(successResponse({ queued: true }, request.id));
  });

  app.get('/api/marketplaces/stores', { preValidation: guard('sales', 'view'), schema: { ...docs('Lojas ligadas', 'Situação, depósito e o endereço do aviso de cada loja. Nunca devolve a credencial.'), ...semFiltros() } }, async (request) =>
    successResponse({ stores: (await services().intake.stores(sessionOf(request, 'view').scope)).map(storeView) }, request.id));

  app.put('/api/marketplaces/stores', { preValidation: guard('settings', 'edit'), config: write, schema: docs('Configura a loja', 'Corpo { marketplace, displayName, locationId, payoutTermDays, salespersonId }. A loja precisa estar conectada em Integrações.', storeBody) }, async (request) => {
    const { scope, actorId } = sessionOf(request, 'edit');
    const body = storeBody.parse(request.body);
    const connection = await services().connections.identity(scope, body.marketplace);
    if (!connection) throw new MarketplaceOrderError('MARKETPLACE_CONNECTION_REQUIRED');
    return successResponse({ store: storeView(await services().intake.configureStore(scope, { ...body, ...connection }, actorId)) }, request.id);
  });

  app.post('/api/marketplaces/stores/:id/activate', { preValidation: guard('settings', 'edit'), config: write, schema: docs('Liga a loja', 'Só com depósito ativo. Pedidos pagos antes da primeira vez não viram venda.') }, async (request) => {
    const { scope, actorId } = sessionOf(request, 'edit');
    return successResponse({ store: storeView(await services().intake.activateStore(scope, id(request), actorId)) }, request.id);
  });

  app.post('/api/marketplaces/stores/:id/pause', { preValidation: guard('settings', 'edit'), config: write, schema: docs('Pausa a loja', 'Os pedidos continuam entrando na fila; nada vira venda até ligar de novo.') }, async (request) => {
    const { scope, actorId } = sessionOf(request, 'edit');
    return successResponse({ store: storeView(await services().intake.pauseStore(scope, id(request), actorId)) }, request.id);
  });

  app.get('/api/marketplaces/stores/:id/items', { preValidation: guard('products', 'view'), schema: { ...docs('Anúncios ligados', 'Anúncio e variação (ou SKU) e o produto do catálogo.'), ...semFiltros(), ...documentParams(idParams) } }, async (request) =>
    successResponse({ items: await services().mappings.list(sessionOf(request, 'view').scope, id(request)) }, request.id));

  app.put('/api/marketplaces/stores/:id/items', { preValidation: guard('products', 'edit'), config: write, schema: docs('Liga um anúncio a um produto', 'Corpo { listingId, variationId, sku, itemId, variantId }. Os pedidos parados por este item voltam à fila.', linkBody) }, async (request) => {
    const { scope, actorId } = sessionOf(request, 'edit');
    return successResponse({ item: await services().mappings.link(scope, id(request), linkBody.parse(request.body), actorId) }, request.id);
  });
}
