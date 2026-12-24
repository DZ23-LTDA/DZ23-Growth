import { z } from 'zod';

import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { PurchaseApprovalRuleService } from '../purchases/approvals/approval.service.js';
import { PurchaseOrderService } from '../purchases/orders/order.service.js';
import { postgresPurchaseBackend } from '../purchases/purchases.backend.js';
import {
  CENTS, DATE, E401, E403_APPROVE, E403_CREATE, E403_READ, E403_RECORD, E403_SETTINGS, E503, IDEMPOTENCY_KEY, PAGE, QTY_MILLI, REASON, UUID, errorEnvelope, idParams, idParamsSchema, ok, purchaseAccessFirst,
  purchaseCompanyWideAccessFirst, purchaseContext, security, tags,
} from '../purchases/purchase-http.js';
import { PURCHASE_ORDER_STATUSES } from '../purchases/purchases.types.js';
import { documentQuery, documentParams, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { PurchaseBackend } from '../purchases/purchases.backend.js';
import type { PurchaseOrderInput, PurchaseOrderLineInput, PurchaseOrderPatch } from '../purchases/purchases.types.js';

/**
 * F5-C1: API dos pedidos de compra e da alçada de aprovação.
 *
 *   GET   /api/purchases/orders                    view    lista (unidade de negócio da pessoa, "só os seus"), contadores por situação
 *   POST  /api/purchases/orders                    create  cria em rascunho (idempotente pela idempotencyKey; 201, repetição 200)
 *   GET   /api/purchases/orders/:id                view
 *   PATCH /api/purchases/orders/:id                edit    só rascunho, com expectedVersion
 *   POST  /api/purchases/orders/:id/submit         edit    rascunho → aguardando_aprovacao
 *   GET   /api/purchases/orders/:id/preview        view    prévia da aprovação (previewHash, alçada)
 *   POST  /api/purchases/orders/:id/approve        approve confirmação vinculada ao previewHash (idempotente)
 *   POST  /api/purchases/orders/:id/reject         approve volta para rascunho, com motivo
 *   POST  /api/purchases/orders/:id/cancel         delete  (+ approve se já enviado/aprovado), com motivo
 *   GET   /api/purchases/orders/:id/timeline       view    linha do tempo
 *   GET   /api/purchases/approval-rule             view    alçada da empresa
 *   PUT   /api/purchases/approval-rule             settings.edit
 *   GET   /api/purchases/locations                 view    FIX-O7: depósitos ativos para o pedido (unidade da pessoa; sem saldo nem custo)
 *
 * FIX-O7: o detalhe e a prévia do pedido trazem `createdByName` (só o nome de quem criou; fora do previewHash).
 * Inventário de acesso: fragmento `f5-compras`. Junção: `app.ts` chama `registerPurchaseOrdersRoutes(app)` depois de
 * `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export type PurchaseOrdersPluginDependencies = {
  /** Repositórios + transação. Padrão: Postgres (`app.database`). App de teste: `inMemoryPurchaseBackend()`. */
  backend?: PurchaseBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  now?: () => Date;
};

/** As duas rotas de compras (pedidos e cotações) usam as MESMAS dependências (o mesmo backend: a escolha da cotação cria pedidos). */
export type PurchasesPluginDependencies = PurchaseOrdersPluginDependencies;

const FACTOR4 = z.number().int().positive().max(9_999_999_999);
const UNIT = z.string().regex(/^[A-Z0-9]{1,6}$/u, 'Unidade de compra: até 6 letras maiúsculas ou números (ex.: CX, UN).');
const lineBody = z.object({
  productId: UUID,
  description: z.string().trim().min(1).max(300).optional(),
  qtyMilli: QTY_MILLI,
  purchaseUnit: UNIT.optional(),
  conversionFactor4: FACTOR4.optional(),
  unitPriceCents: CENTS,
  discountCents: CENTS.optional(),
  ipiCents: CENTS.optional(),
  icmsStCents: CENTS.optional(),
}).strict();
const termsBody = z.object({
  installments: z.array(z.object({ days: z.number().int().min(0).max(3650), percentPpm: z.number().int().min(1).max(1_000_000) }).strict()).min(1).max(60),
}).strict();
const headerFields = {
  supplierPartyId: UUID,
  locationId: UUID,
  businessUnitId: UUID.nullable().optional(),
  expectedOn: DATE.nullable().optional(),
  paymentTerms: termsBody.optional(),
  freightCents: CENTS.optional(),
  insuranceCents: CENTS.optional(),
  otherCents: CENTS.optional(),
  discountCents: CENTS.optional(),
  notes: z.string().max(2000).nullable().optional(),
};
const createBody = z.object({ idempotencyKey: IDEMPOTENCY_KEY, ...headerFields, lines: z.array(lineBody).min(1).max(500) }).strict();
const patchBody = z.object({
  expectedVersion: z.number().int().min(1),
  supplierPartyId: UUID.optional(),
  locationId: UUID.optional(),
  businessUnitId: headerFields.businessUnitId,
  expectedOn: headerFields.expectedOn,
  paymentTerms: headerFields.paymentTerms,
  freightCents: headerFields.freightCents,
  insuranceCents: headerFields.insuranceCents,
  otherCents: headerFields.otherCents,
  discountCents: headerFields.discountCents,
  notes: headerFields.notes,
  lines: z.array(lineBody).min(1).max(500).optional(),
}).strict();
const approveBody = z.object({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia.'), idempotencyKey: IDEMPOTENCY_KEY }).strict();
const reasonBody = z.object({ reason: REASON }).strict();
const listQuery = z.object({ status: z.enum(PURCHASE_ORDER_STATUSES).optional(), supplierPartyId: UUID.optional(), ...PAGE }).strict();
const emptyQuery = z.object({}).strict();
const ruleBody = z.object({
  minTotalCents: CENTS,
  requireDifferentApprover: z.boolean(),
  active: z.boolean(),
  expectedVersion: z.number().int().min(0),
}).strict();

type LineBody = z.infer<typeof lineBody>;
function toLine(line: LineBody): PurchaseOrderLineInput {
  return {
    productId: line.productId,
    qtyMilli: line.qtyMilli,
    unitPriceCents: line.unitPriceCents,
    ...(line.description !== undefined ? { description: line.description } : {}),
    ...(line.purchaseUnit !== undefined ? { purchaseUnit: line.purchaseUnit } : {}),
    ...(line.conversionFactor4 !== undefined ? { conversionFactor4: line.conversionFactor4 } : {}),
    ...(line.discountCents !== undefined ? { discountCents: line.discountCents } : {}),
    ...(line.ipiCents !== undefined ? { ipiCents: line.ipiCents } : {}),
    ...(line.icmsStCents !== undefined ? { icmsStCents: line.icmsStCents } : {}),
  };
}

type HeaderBody = {
  supplierPartyId?: string | undefined; locationId?: string | undefined; businessUnitId?: string | null | undefined; expectedOn?: string | null | undefined;
  paymentTerms?: { installments: Array<{ days: number; percentPpm: number }> } | undefined; freightCents?: number | undefined; insuranceCents?: number | undefined;
  otherCents?: number | undefined; discountCents?: number | undefined; notes?: string | null | undefined;
};

function toHeader(body: HeaderBody): Omit<PurchaseOrderPatch, 'lines'> {
  return {
    ...(body.supplierPartyId !== undefined ? { supplierPartyId: body.supplierPartyId } : {}),
    ...(body.locationId !== undefined ? { locationId: body.locationId } : {}),
    ...(body.businessUnitId !== undefined ? { businessUnitId: body.businessUnitId } : {}),
    ...(body.expectedOn !== undefined ? { expectedOn: body.expectedOn } : {}),
    ...(body.paymentTerms !== undefined ? { paymentTerms: { installments: body.paymentTerms.installments.map((item) => ({ ...item })) } } : {}),
    ...(body.freightCents !== undefined ? { freightCents: body.freightCents } : {}),
    ...(body.insuranceCents !== undefined ? { insuranceCents: body.insuranceCents } : {}),
    ...(body.otherCents !== undefined ? { otherCents: body.otherCents } : {}),
    ...(body.discountCents !== undefined ? { discountCents: body.discountCents } : {}),
    ...(body.notes !== undefined ? { notes: body.notes } : {}),
  };
}

// FIX-F5-O1: erros por operação (antes um 409/422/403 único, com códigos de outras operações, era copiado em todas).
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou campo desconhecido)');
const E400_PATCH = errorEnvelope(400, ['VALIDATION_ERROR', 'PURCHASE_ORDER_PATCH_EMPTY'], 'Pedido inválido (campo fora do formato, campo desconhecido ou nada para alterar)');
const E404 = errorEnvelope(404, ['PURCHASE_ORDER_NOT_FOUND'], 'Pedido não encontrado nesta empresa (ou fora do que o perfil vê: unidade fora do alcance, outro dono com "só os seus")');
const E404_REPLAY = errorEnvelope(404, ['PURCHASE_ORDER_NOT_FOUND'], 'A chave de envio é de um pedido seu que você não vê mais (unidade fora do alcance): igual ao inexistente');
const E409_CREATE = errorEnvelope(409, ['PURCHASE_ORDER_IDEMPOTENCY_CONFLICT', 'PURCHASE_CONCURRENT_UPDATE'], 'Você já usou esta chave de envio com outro corpo, ou outra operação concorreu');
const E409_UPDATE = errorEnvelope(409, ['PURCHASE_ORDER_CONCURRENT_UPDATE', 'PURCHASE_ORDER_NOT_EDITABLE', 'PURCHASE_CONCURRENT_UPDATE'],
  'Versão diferente da que você viu, ou o pedido não está mais em rascunho');
const E409_SUBMIT = errorEnvelope(409, ['PURCHASE_ORDER_STATUS_INVALID', 'PURCHASE_ORDER_CONCURRENT_UPDATE', 'PURCHASE_CONCURRENT_UPDATE'], 'O pedido não está em rascunho, ou outra pessoa o alterou ao mesmo tempo');
const E409_APPROVE = errorEnvelope(409, ['PURCHASE_ORDER_IDEMPOTENCY_CONFLICT', 'PURCHASE_ORDER_STATUS_INVALID', 'PURCHASE_ORDER_PREVIEW_STALE',
  'PURCHASE_ORDER_CONCURRENT_UPDATE', 'PURCHASE_CONCURRENT_UPDATE'], 'O pedido mudou depois da prévia, não está aguardando aprovação, ou a chave já foi usada com outra prévia');
const E409_REJECT = errorEnvelope(409, ['PURCHASE_ORDER_STATUS_INVALID', 'PURCHASE_ORDER_CONCURRENT_UPDATE', 'PURCHASE_CONCURRENT_UPDATE'], 'O pedido não está aguardando aprovação');
const E409_CANCEL = errorEnvelope(409, ['PURCHASE_ORDER_STATUS_INVALID', 'PURCHASE_ORDER_PARTIALLY_RECEIVED', 'PURCHASE_ORDER_CONCURRENT_UPDATE', 'PURCHASE_CONCURRENT_UPDATE'],
  'Pedido já recebido, cancelado ou parcialmente recebido (este não cancela)');
const E409_RULE = errorEnvelope(409, ['PURCHASE_APPROVAL_RULE_CONCURRENT_UPDATE'], 'Outra pessoa alterou a alçada (expectedVersion diferente)');
const E422_ORDER = errorEnvelope(422, ['PURCHASE_ORDER_INVALID', 'PURCHASE_SUPPLIER_INVALID', 'PURCHASE_PRODUCT_INVALID', 'PURCHASE_LOCATION_INVALID',
  'PURCHASE_TERMS_INVALID'], 'Fornecedor sem papel de fornecedor, item que não é produto, depósito inexistente/desativado/de unidade fora do alcance (mesma resposta), condição que não soma 100% ou valores inválidos');
const E422_KEY = errorEnvelope(422, ['PURCHASE_ORDER_INVALID'], 'Chave de envio ou previewHash fora do formato');
const E422_REASON = errorEnvelope(422, ['PURCHASE_ORDER_INVALID'], 'Motivo vazio ou com mais de 500 caracteres');
const E422_RULE = errorEnvelope(422, ['PURCHASE_APPROVAL_RULE_INVALID'], 'Valor mínimo da alçada inválido');
const read = { 200: ok('Pedido de compra'), 400: E400, 401: E401, 403: E403_READ, 404: E404 };
const onRecord = { 200: ok('Pedido de compra'), 400: E400, 401: E401, 403: E403_RECORD, 404: E404, 503: E503 };const params = idParamsSchema;
const BODY_NOTE = 'Linha: { productId, description?, qtyMilli (milésimos na unidade de compra), purchaseUnit? (padrão: unidade do produto), conversionFactor4? (×10⁴; "CX com 12" = 120000; padrão 10000), unitPriceCents, discountCents?, ipiCents?, icmsStCents? }. Totais calculados no servidor: linha = quantidade × preço (meio-par) − desconto + IPI + ST; total = Σ linhas + frete + seguro + outras − desconto. paymentTerms: { installments: [{ days, percentPpm }] } somando 1.000.000 (padrão: à vista).';

const schemas = {
  list: { tags, security, summary: 'Lista os pedidos de compra', description: 'Query: status, supplierPartyId, limit (1 a 100, padrão 50), offset. Mais novos primeiro (created_at, id). counters: quantos por situação no mesmo recorte; partial: true quando o perfil vê só os seus.', response: { 200: ok('Pedidos'), 400: E400, 401: E401, 403: E403_READ } },
  create: { tags, security, summary: 'Cria pedido de compra (rascunho, idempotente)', description: `Corpo { idempotencyKey (16 a 128), supplierPartyId (pessoa com papel fornecedor), locationId (depósito), businessUnitId? (= unidade do depósito), expectedOn?, paymentTerms?, freightCents?, insuranceCents?, otherCents?, discountCents?, notes?, lines (1 a 500) }. ${BODY_NOTE} A chave é de quem envia: mesma chave e mesmo corpo → 200 com o mesmo pedido; corpo diferente → 409 PURCHASE_ORDER_IDEMPOTENCY_CONFLICT; a chave de outra pessoa não conflita (nada revela o pedido dela). Depósito de unidade fora do alcance → 422 PURCHASE_LOCATION_INVALID, igual ao inexistente. Número PC-000001 por empresa, sem buraco.`,
    response: { 200: ok('Pedido de compra (repetição)'), 201: ok('Pedido criado'), 400: E400, 401: E401, 403: E403_CREATE, 404: E404_REPLAY, 409: E409_CREATE, 422: E422_ORDER, 503: E503 } },
  get: { tags, security, params, summary: 'Pedido de compra', description: 'Fora do que o perfil vê (outra empresa, unidade fora do alcance, outro dono com "só os seus") → 404.', response: read },
  update: { tags, security, params, summary: 'Altera pedido em rascunho', description: `Corpo { expectedVersion, campos do cabeçalho?, lines? (troca todas) }. ${BODY_NOTE} Só rascunho (409 PURCHASE_ORDER_NOT_EDITABLE); versão diferente → 409 PURCHASE_ORDER_CONCURRENT_UPDATE.`,
    response: { ...onRecord, 400: E400_PATCH, 409: E409_UPDATE, 422: E422_ORDER } },
  submit: { tags, security, params, summary: 'Envia para aprovação', description: 'rascunho → aguardando_aprovacao. Toda aprovação é feita por uma pessoa com purchases.approve, com a prévia (regra 6). Resposta com approvalRequired e differentApproverRequired (alçada: a partir do valor, quem criou não aprova).', response: { ...onRecord, 409: E409_SUBMIT } },
  preview: { tags, security, params, summary: 'Prévia da aprovação', description: 'Devolve o pedido, o previewHash (versão, itens, quantidades e valores informados), a alçada vigente, se a alçada pede outro aprovador e se quem pede pode aprovar.', response: read },
  approve: { tags, security, params, summary: 'Aprova o pedido', description: 'Corpo { previewHash, idempotencyKey }. Pedido mudou depois da prévia → 409 PURCHASE_ORDER_PREVIEW_STALE; alçada que pede outro aprovador → 403 PURCHASE_SELF_APPROVAL_FORBIDDEN; mesma chave → 200 com o mesmo resultado (replayed).', response: { ...onRecord, 403: E403_APPROVE, 409: E409_APPROVE, 422: E422_KEY } },
  reject: { tags, security, params, summary: 'Recusa o pedido', description: 'Corpo { reason }. aguardando_aprovacao → rascunho (quem comprou corrige e envia de novo).', response: { ...onRecord, 403: E403_APPROVE, 409: E409_REJECT, 422: E422_REASON } },
  cancel: { tags, security, params, summary: 'Cancela o pedido', description: 'Corpo { reason }. Rascunho: purchases.delete; enviado ou aprovado: purchases.delete e purchases.approve. Parcialmente recebido → 409 PURCHASE_ORDER_PARTIALLY_RECEIVED; recebido ou cancelado → 409.', response: { ...onRecord, 409: E409_CANCEL, 422: E422_REASON } },
  timeline: { tags, security, params, summary: 'Linha do tempo do pedido', description: 'Eventos só inserção (criado, alterado com o resumo da mudança, enviado, aprovado, recusado, cancelado, recebimento, devolução), em ordem estável (occurred_at, id).', response: read },
  ruleGet: { tags, security, summary: 'Alçada de aprovação da empresa', description: 'rule = null: sem alçada (quem tem purchases.approve aprova, inclusive o próprio pedido).', response: { 200: ok('Alçada'), 401: E401, 403: E403_READ } },
  locations: { tags, security, summary: 'Depósitos para o pedido de compra', description: 'FIX-O7: { items: [{ id, code, name, businessUnitId }] } — depósitos ATIVOS da empresa, sem saldo nem custo, para quem compra (não exige estoque: ver). O dono vê todas as unidades; os outros, os depósitos sem unidade e os das suas unidades (sem unidade nenhuma: só os sem unidade). Ordem: sem unidade primeiro, depois unidade, código e id.', response: { 200: ok('Depósitos'), 400: E400, 401: E401, 403: E403_READ } },
  rulePut: { tags, security, summary: 'Configura a alçada de aprovação', description: 'Corpo { minTotalCents, requireDifferentApprover, active, expectedVersion (0 para criar) }. A partir de minTotalCents (inclusive) e com requireDifferentApprover, quem criou o pedido não aprova. Exige settings.edit.', response: { 200: ok('Alçada'), 400: E400, 401: E401, 403: E403_SETTINGS, 409: E409_RULE, 422: E422_RULE, 503: E503 } },
} as const;

export async function registerPurchaseOrdersRoutes(app: FastifyInstance, dependencies: PurchaseOrdersPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresPurchaseBackend(app.database) as PurchaseBackend<unknown>);
  const orders = new PurchaseOrderService<unknown>({ backend, ...(dependencies.now ? { now: dependencies.now } : {}) });
  const rules = new PurchaseApprovalRuleService<unknown>({ backend });
  const sink = dependencies.audit ?? auditSinkOf(app);
  const read = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:read', sink);
  const write = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:write', sink);
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;

  app.get('/api/purchases/orders', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const query = listQuery.parse(request.query ?? {});
    const result = await orders.list(await read(request), {
      ...(query.status ? { status: query.status } : {}),
      ...(query.supplierPartyId ? { supplierPartyId: query.supplierPartyId } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.offset !== undefined ? { offset: query.offset } : {}),
    });
    return successResponse(result, request.id);
  });

  app.post('/api/purchases/orders', { schema: schemas.create, preValidation: purchaseAccessFirst('purchases', 'create') }, async (request, reply) => {
    const body = createBody.parse(request.body);
    const input: PurchaseOrderInput = { ...toHeader(body), supplierPartyId: body.supplierPartyId, locationId: body.locationId, lines: body.lines.map(toLine) };
    const result = await orders.create(await write(request), input, body.idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ order: result.order, replayed: result.replayed }, request.id));
  });

  app.get('/api/purchases/orders/:id', { schema: { ...schemas.get, ...documentParams(idParams) }, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const id = idOf(request);
    return successResponse({ order: await orders.get(await read(request), id) }, request.id);
  });

  app.patch('/api/purchases/orders/:id', { schema: schemas.update, preValidation: purchaseAccessFirst('purchases', 'edit') }, async (request) => {
    const id = idOf(request);
    const body = patchBody.parse(request.body ?? {});
    const patch: PurchaseOrderPatch = { ...toHeader(body), ...(body.lines !== undefined ? { lines: body.lines.map(toLine) } : {}) };
    return successResponse({ order: await orders.update(await write(request), id, patch, body.expectedVersion) }, request.id);
  });

  app.post('/api/purchases/orders/:id/submit', { schema: schemas.submit, preValidation: purchaseAccessFirst('purchases', 'edit') }, async (request) => {
    const id = idOf(request);
    const { approvalRequired, differentApproverRequired, ...order } = await orders.submit(await write(request), id);
    return successResponse({ order, approvalRequired, differentApproverRequired }, request.id);
  });

  app.get('/api/purchases/orders/:id/preview', { schema: { ...schemas.preview, ...semFiltros(), ...documentParams(idParams) }, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const id = idOf(request);
    return successResponse(await orders.preview(await read(request), id), request.id);
  });

  app.post('/api/purchases/orders/:id/approve', { schema: schemas.approve, preValidation: purchaseAccessFirst('purchases', 'approve') }, async (request) => {
    const id = idOf(request);
    const body = approveBody.parse(request.body ?? {});
    const result = await orders.approve(await write(request), id, { previewHash: body.previewHash, idempotencyKey: body.idempotencyKey });
    return successResponse({ order: result.order, replayed: result.replayed }, request.id);
  });

  app.post('/api/purchases/orders/:id/reject', { schema: schemas.reject, preValidation: purchaseAccessFirst('purchases', 'approve') }, async (request) => {
    const id = idOf(request);
    const body = reasonBody.parse(request.body ?? {});
    return successResponse({ order: await orders.reject(await write(request), id, body.reason) }, request.id);
  });

  app.post('/api/purchases/orders/:id/cancel', { schema: schemas.cancel, preValidation: purchaseAccessFirst('purchases', 'delete') }, async (request) => {
    const id = idOf(request);
    const body = reasonBody.parse(request.body ?? {});
    return successResponse({ order: await orders.cancel(await write(request), id, body.reason) }, request.id);
  });

  app.get('/api/purchases/orders/:id/timeline', { schema: { ...schemas.timeline, ...semFiltros(), ...documentParams(idParams) }, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const id = idOf(request);
    return successResponse({ events: await orders.timeline(await read(request), id) }, request.id);
  });

  // F5-H2: a alçada é configuração da empresa inteira — "só os seus" (ver ou configurar) recebe 403 ACCESS_OWN_ONLY.
  app.get('/api/purchases/approval-rule', { schema: { ...schemas.ruleGet, ...semFiltros() }, preValidation: purchaseCompanyWideAccessFirst('purchases', 'view') }, async (request) => (
    successResponse({ rule: await rules.get(await read(request)) }, request.id)
  ));

  app.put('/api/purchases/approval-rule', { schema: schemas.rulePut, preValidation: purchaseCompanyWideAccessFirst('settings', 'edit') }, async (request) => {
    const body = ruleBody.parse(request.body ?? {});
    return successResponse({ rule: await rules.save(await write(request), body) }, request.id);
  });

  // FIX-O7 (P-d): depósitos para quem COMPRA (sem exigir estoque: ver). Cadastro de trabalho: "só os seus" também escolhe o
  // depósito do próprio pedido. Unidade: o dono vê todas; os outros SEMPRE com a lista das suas (vazia = só os sem unidade).
  app.get('/api/purchases/locations', { schema: { ...schemas.locations, ...documentQuery(emptyQuery) }, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    emptyQuery.parse(request.query ?? {});
    const ctx = await read(request);
    const units: readonly string[] | 'all' = ctx.access.isOwner === true ? 'all' : [...ctx.businessUnitIds];
    const items = await backend.transaction(ctx.scope, (tx) => backend.references.activeLocations(tx, ctx.scope, units));
    return successResponse({ items }, request.id);
  });
}
