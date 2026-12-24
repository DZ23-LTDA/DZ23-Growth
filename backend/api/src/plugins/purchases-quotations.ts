import { z } from 'zod';

import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { PurchaseOrderService } from '../purchases/orders/order.service.js';
import { postgresPurchaseBackend } from '../purchases/purchases.backend.js';
import {
  CENTS, DATE, E401, E403_CREATE, E403_READ, E403_RECORD, E503, IDEMPOTENCY_KEY, PAGE, QTY_MILLI, REASON, UUID, errorEnvelope, idParams, idParamsSchema, ok, purchaseAccessFirst,
  purchaseContext, security, tags,
} from '../purchases/purchase-http.js';
import { PURCHASE_QUOTATION_STATUSES } from '../purchases/purchases.types.js';
import { PurchaseQuotationService } from '../purchases/quotations/quotation.service.js';
import { documentQuery, documentParams, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PurchaseBackend } from '../purchases/purchases.backend.js';
import type { PurchasesPluginDependencies } from './purchases-orders.js';

/**
 * F5-C1: API das cotações de compra.
 *
 *   GET   /api/purchases/quotations                  view    lista ("só os seus" pelo criador)
 *   POST  /api/purchases/quotations                  create  cria aberta (idempotente pela idempotencyKey; 201, repetição 200)
 *   GET   /api/purchases/quotations/:id              view
 *   POST  /api/purchases/quotations/:id/proposals    edit    registra (regrava) a proposta de um fornecedor convidado
 *   GET   /api/purchases/quotations/:id/comparison   view    menor preço por item, total e prazo por fornecedor
 *   POST  /api/purchases/quotations/:id/choose       create  escolha por item → um pedido (rascunho) por fornecedor (idempotente)
 *   POST  /api/purchases/quotations/:id/cancel       delete  cancela a aberta, com motivo
 *
 * Inventário de acesso: fragmento `f5-compras`. Junção: `app.ts` chama `registerPurchaseQuotationsRoutes(app)` junto com
 * `registerPurchaseOrdersRoutes(app)`.
 */
export type PurchaseQuotationsPluginDependencies = PurchasesPluginDependencies;

const createBody = z.object({
  idempotencyKey: IDEMPOTENCY_KEY,
  items: z.array(z.object({ productId: UUID, qtyMilli: QTY_MILLI }).strict()).min(1).max(200),
  supplierPartyIds: z.array(UUID).min(1).max(20),
  dueOn: DATE,
  notes: z.string().max(2000).nullable().optional(),
}).strict();
const proposalBody = z.object({
  supplierPartyId: UUID,
  lines: z.array(z.object({ productId: UUID, unitPriceCents: CENTS, leadTimeDays: z.number().int().min(0).max(3650).nullable() }).strict()).min(1).max(200),
  terms: z.string().trim().max(2000).nullable(),
}).strict();
const chooseBody = z.object({
  idempotencyKey: IDEMPOTENCY_KEY,
  locationId: UUID,
  choice: z.array(z.object({ productId: UUID, supplierPartyId: UUID }).strict()).min(1).max(200),
}).strict();
const reasonBody = z.object({ reason: REASON }).strict();
const listQuery = z.object({ status: z.enum(PURCHASE_QUOTATION_STATUSES).optional(), ...PAGE }).strict();

// FIX-F5-O1: erros por operação (antes um 409/422/403 único, com códigos de outras operações, era copiado em todas).
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou campo desconhecido)');
const E404 = errorEnvelope(404, ['PURCHASE_QUOTATION_NOT_FOUND'], 'Cotação não encontrada nesta empresa (ou de outra pessoa com "só os seus")');
const E409_CREATE = errorEnvelope(409, ['PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT', 'PURCHASE_CONCURRENT_UPDATE'], 'Você já usou esta chave de envio com outro corpo, ou outra operação concorreu');
const E409_OPEN = errorEnvelope(409, ['PURCHASE_QUOTATION_CLOSED', 'PURCHASE_CONCURRENT_UPDATE'], 'A cotação já foi concluída ou cancelada, ou outra pessoa a alterou ao mesmo tempo');
const E409_CHOOSE = errorEnvelope(409, ['PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT', 'PURCHASE_QUOTATION_ALREADY_CHOSEN', 'PURCHASE_QUOTATION_CLOSED',
  'PURCHASE_CONCURRENT_UPDATE'], 'A mesma chave com outra escolha, outra escolha depois de concluída, ou a cotação foi cancelada');
const E422_CREATE = errorEnvelope(422, ['PURCHASE_QUOTATION_INVALID', 'PURCHASE_SUPPLIER_INVALID', 'PURCHASE_PRODUCT_INVALID'],
  'Itens repetidos ou sem quantidade, fornecedor sem papel de fornecedor, item que não é produto ou prazo inválido');
const E422_PROPOSAL = errorEnvelope(422, ['PURCHASE_QUOTATION_INVALID', 'PURCHASE_QUOTATION_SUPPLIER_NOT_INVITED'],
  'Fornecedor não convidado, item fora da cotação, preço/prazo inválido ou total da oferta acima do teto de centavos');
const E422_COMPARISON = errorEnvelope(422, ['PURCHASE_QUOTATION_INVALID'], 'A soma das ofertas de um fornecedor passa do teto de centavos');
const E422_CHOOSE = errorEnvelope(422, ['PURCHASE_QUOTATION_INVALID', 'PURCHASE_QUOTATION_CHOICE_INVALID', 'PURCHASE_ORDER_INVALID', 'PURCHASE_SUPPLIER_INVALID',
  'PURCHASE_PRODUCT_INVALID', 'PURCHASE_LOCATION_INVALID'], 'Escolha que deixa item sem fornecedor com proposta, depósito inexistente/desativado/fora do alcance (mesma resposta) ou cadastro inválido');
const E422_REASON = errorEnvelope(422, ['PURCHASE_QUOTATION_INVALID'], 'Motivo vazio ou com mais de 500 caracteres');
const read = { 200: ok('Cotação'), 400: E400, 401: E401, 403: E403_READ, 404: E404 };
const onRecord = { 200: ok('Cotação'), 400: E400, 401: E401, 403: E403_RECORD, 404: E404, 503: E503 };const params = idParamsSchema;

const schemas = {
  list: { tags, security, summary: 'Lista as cotações', description: 'Query: status (aberta | concluida | cancelada), limit, offset. Mais novas primeiro.', response: { 200: ok('Cotações'), 400: E400, 401: E401, 403: E403_READ } },
  create: { tags, security, summary: 'Cria cotação (idempotente)', description: 'Corpo { idempotencyKey, items: [{ productId, qtyMilli }] (1 a 200, sem repetir produto), supplierPartyIds (1 a 20, pessoas com papel fornecedor), dueOn, notes? }. A chave é de quem envia: mesma chave e mesmo corpo (em qualquer ordem de itens e fornecedores) → 200; corpo diferente → 409 PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT; a chave de outra pessoa não conflita.',
    response: { 200: ok('Cotação (repetição)'), 201: ok('Cotação criada'), 400: E400, 401: E401, 403: E403_CREATE, 409: E409_CREATE, 422: E422_CREATE, 503: E503 } },
  get: { tags, security, params, summary: 'Cotação', description: 'Itens, convidados (condições e resposta) e propostas.', response: read },
  proposal: { tags, security, params, summary: 'Registra a proposta de um fornecedor', description: 'Corpo { supplierPartyId (convidado), lines: [{ productId (item da cotação), unitPriceCents, leadTimeDays }], terms }. Regrava a proposta inteira daquele fornecedor. Só com a cotação aberta (409); exige purchases.edit na cotação.', response: { ...onRecord, 409: E409_OPEN, 422: E422_PROPOSAL } },
  comparison: { tags, security, params, summary: 'Compara as propostas', description: 'Por item: ofertas (preço, total = quantidade × preço meio-par, prazo) e o menor preço (empate: menor prazo). Por fornecedor: itens cotados, total e maior prazo. Soma acima do teto de centavos → 422.', response: { ...read, 422: E422_COMPARISON } },
  choose: { tags, security, params, summary: 'Escolhe e gera os pedidos', description: 'Corpo { idempotencyKey, locationId (depósito dos pedidos), choice: [{ productId, supplierPartyId }] cobrindo todos os itens, cada um com proposta do fornecedor escolhido }. Gera um pedido em rascunho por fornecedor e conclui a cotação: exige purchases.create E purchases.edit NA cotação (editar só os seus não escolhe a cotação de outra pessoa → 403 ACCESS_OWN_ONLY). Mesma chave e mesma escolha → 200 com os mesmos pedidos (só os que você vê); mesma chave e outra escolha → 409 PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT; outra chave depois de concluída → 409 PURCHASE_QUOTATION_ALREADY_CHOSEN.',
    response: { ...onRecord, 201: ok('Pedidos gerados'), 409: E409_CHOOSE, 422: E422_CHOOSE } },
  cancel: { tags, security, params, summary: 'Cancela a cotação', description: 'Corpo { reason }. Só a aberta; exige purchases.delete na cotação.', response: { ...onRecord, 409: E409_OPEN, 422: E422_REASON } },
} as const;

export async function registerPurchaseQuotationsRoutes(app: FastifyInstance, dependencies: PurchaseQuotationsPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresPurchaseBackend(app.database) as PurchaseBackend<unknown>);
  const now = dependencies.now ? { now: dependencies.now } : {};
  const orders = new PurchaseOrderService<unknown>({ backend, ...now });
  const quotations = new PurchaseQuotationService<unknown>({ backend, orders, ...now });
  const sink = dependencies.audit ?? auditSinkOf(app);
  const read = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:read', sink);
  const write = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:write', sink);
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;

  app.get('/api/purchases/quotations', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const query = listQuery.parse(request.query ?? {});
    const result = await quotations.list(await read(request), {
      ...(query.status ? { status: query.status } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.offset !== undefined ? { offset: query.offset } : {}),
    });
    return successResponse(result, request.id);
  });

  app.post('/api/purchases/quotations', { schema: schemas.create, preValidation: purchaseAccessFirst('purchases', 'create') }, async (request, reply) => {
    const body = createBody.parse(request.body);
    const result = await quotations.create(await write(request), {
      items: body.items.map((item) => ({ ...item })), supplierPartyIds: [...body.supplierPartyIds], dueOn: body.dueOn,
      ...(body.notes !== undefined ? { notes: body.notes } : {}),
    }, body.idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ quotation: result.quotation, replayed: result.replayed }, request.id));
  });

  app.get('/api/purchases/quotations/:id', { schema: { ...schemas.get, ...documentParams(idParams) }, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const id = idOf(request);
    return successResponse({ quotation: await quotations.get(await read(request), id) }, request.id);
  });

  app.post('/api/purchases/quotations/:id/proposals', { schema: schemas.proposal, preValidation: purchaseAccessFirst('purchases', 'edit') }, async (request) => {
    const id = idOf(request);
    const body = proposalBody.parse(request.body ?? {});
    const quotation = await quotations.recordProposal(await write(request), id, body.supplierPartyId,
      body.lines.map((line) => ({ ...line })), body.terms === null || body.terms === '' ? null : body.terms);
    return successResponse({ quotation }, request.id);
  });

  app.get('/api/purchases/quotations/:id/comparison', { schema: { ...schemas.comparison, ...semFiltros(), ...documentParams(idParams) }, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const id = idOf(request);
    return successResponse({ comparison: await quotations.compare(await read(request), id) }, request.id);
  });

  app.post('/api/purchases/quotations/:id/choose', { schema: schemas.choose, preValidation: purchaseAccessFirst('purchases', 'create') }, async (request, reply) => {
    const id = idOf(request);
    const body = chooseBody.parse(request.body ?? {});
    const result = await quotations.choose(await write(request), id, { choice: body.choice.map((item) => ({ ...item })), locationId: body.locationId }, body.idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ orders: result.orders, replayed: result.replayed }, request.id));
  });

  app.post('/api/purchases/quotations/:id/cancel', { schema: schemas.cancel, preValidation: purchaseAccessFirst('purchases', 'delete') }, async (request) => {
    const id = idOf(request);
    const body = reasonBody.parse(request.body ?? {});
    return successResponse({ quotation: await quotations.cancel(await write(request), id, body.reason) }, request.id);
  });
}
