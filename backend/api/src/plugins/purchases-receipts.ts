import { z } from 'zod';

import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  CENTS, E401, E403_CREATE, E403_READ, E403_RECORD, E503, IDEMPOTENCY_KEY, PAGE, QTY_MILLI, REASON, UUID, DATE, errorEnvelope, idParams, idParamsSchema, ok,
  purchaseAccessFirst, purchaseContext, security, tags,
} from '../purchases/purchase-http.js';
import { PurchaseReceiptService } from '../purchases/receipts/receipt.service.js';
import { postgresReceiptBackend } from '../purchases/receipts/receipt.backend.js';
import { PURCHASE_RECEIPT_STATUSES } from '../purchases/receipts/receipt.types.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { ReceiptBackend } from '../purchases/receipts/receipt.backend.js';
import type { ReceiptLineInput, ReceiptPayablePort } from '../purchases/receipts/receipt.types.js';

/**
 * F5-C2: API do recebimento de compra (parcial ou total), da conferência e da entrada no estoque com custo.
 *
 *   GET  /api/purchases/receipts                 view    lista (unidade de negócio, "só os seus"), mais novos primeiro
 *   POST /api/purchases/receipts                 create  inicia (idempotente pela idempotencyKey; 201, repetição 200)
 *   GET  /api/purchases/receipts/:id             view
 *   PUT  /api/purchases/receipts/:id/lines       edit    conferência: itens, lote, despesas do cabeçalho (expectedVersion)
 *   GET  /api/purchases/receipts/:id/preview     view    prévia do confirm (previewHash; custo médio ESTIMADO, fora do hash)
 *   POST /api/purchases/receipts/:id/confirm     edit    entrada no estoque (+ approve para aceitar divergência)
 *   POST /api/purchases/receipts/:id/cancel      delete  cancela rascunho/em conferência, com motivo
 *
 * Inventário de acesso: fragmento `f5-recebimentos`. Quantidade em milésimos inteiros e dinheiro em centavos inteiros no
 * JSON (zod recusa fração). Junção: `app.ts` chama `registerPurchaseReceiptsRoutes(app, purchaseReceipts)` depois de
 * `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export type PurchaseReceiptsPluginDependencies = {
  /** Compras + recebimento + razão numa transação. Padrão: Postgres (`app.database`). App de teste: `inMemoryReceiptBackend(...)`. */
  backend?: ReceiptBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  now?: () => Date;
  /** Conta a pagar do recebimento (a C4 liga). Sem porta, o confirm não cria título. */
  payable?: ReceiptPayablePort<unknown>;
};

const FACTOR4 = z.number().int().positive().max(9_999_999_999);
const UNIT = z.string().regex(/^[A-Z0-9]{1,6}$/u, 'Unidade de compra: até 6 letras maiúsculas ou números (ex.: CX, UN).');
const lotBody = z.object({ code: z.string().trim().min(1).max(60), expiresOn: DATE.optional(), manufacturedOn: DATE.optional() }).strict();
const lineBody = z.object({
  orderLineId: UUID.nullable(),
  productId: UUID,
  qtyMilli: QTY_MILLI,
  purchaseUnit: UNIT,
  conversionFactor4: FACTOR4,
  unitPriceCents: CENTS,
  discountCents: CENTS,
  ipiCents: CENTS,
  icmsStCents: CENTS,
  lot: lotBody.optional(),
  invoiceTax: z.object({ icmsCents: CENTS, pisCofinsTaxed: z.boolean(), ownUse: z.boolean() }).strict().optional(),
}).strict();
const headerBody = z.object({ freightCents: CENTS, insuranceCents: CENTS, otherCents: CENTS, discountCents: CENTS }).strict();
const invoiceBody = z.object({ issuedOn: DATE, supplierRegime: z.enum(['normal', 'simples', 'mei']) }).strict();
const startBody = z.object({ idempotencyKey: IDEMPOTENCY_KEY, purchaseOrderId: UUID.nullable(), supplierPartyId: UUID, locationId: UUID }).strict();
const linesBody = z.object({ expectedVersion: z.number().int().min(1), header: headerBody.optional(), invoice: invoiceBody.optional(), lines: z.array(lineBody).min(1).max(500) }).strict();
const confirmBody = z.object({
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia.'),
  idempotencyKey: IDEMPOTENCY_KEY,
  acceptedDivergenceIds: z.array(UUID).max(2000),
  chargedCents: CENTS.optional(),
}).strict();
const reasonBody = z.object({ reason: REASON }).strict();
const listQuery = z.object({ status: z.enum(PURCHASE_RECEIPT_STATUSES).optional(), purchaseOrderId: UUID.optional(), withoutNote: z.enum(['true', 'false']).optional(), ...PAGE }).strict();

type LineBody = z.infer<typeof lineBody>;
function toLine(line: LineBody): ReceiptLineInput {
  return {
    orderLineId: line.orderLineId, productId: line.productId, qtyMilli: line.qtyMilli, purchaseUnit: line.purchaseUnit, conversionFactor4: line.conversionFactor4,
    unitPriceCents: line.unitPriceCents, discountCents: line.discountCents, ipiCents: line.ipiCents, icmsStCents: line.icmsStCents,
    ...(line.lot ? { lot: { code: line.lot.code, ...(line.lot.expiresOn ? { expiresOn: line.lot.expiresOn } : {}), ...(line.lot.manufacturedOn ? { manufacturedOn: line.lot.manufacturedOn } : {}) } } : {}),
    ...(line.invoiceTax ? { invoiceTax: line.invoiceTax } : {}),
  };
}

const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Requisição inválida (campo fora do formato, fração em milésimos/centavos ou campo desconhecido)');
const E403_CONFIRM = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'ACCESS_OWN_ONLY'],
  'O perfil não permite conferir (purchases.edit) ou, com aceite de divergência, não permite aprovar (purchases.approve)');
const E404 = errorEnvelope(404, ['PURCHASE_RECEIPT_NOT_FOUND'], 'Recebimento não encontrado nesta empresa (ou fora do que o perfil vê: unidade fora do alcance, outro dono com "só os seus")');
const E404_START = errorEnvelope(404, ['PURCHASE_ORDER_NOT_FOUND', 'PURCHASE_RECEIPT_NOT_FOUND'],
  'Pedido inexistente ou fora do alcance (outra empresa, unidade, "só os seus"); ou a chave é de um recebimento seu que você não vê mais');
const E409_START = errorEnvelope(409, ['PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT', 'PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE', 'PURCHASE_RECEIPT_CONCURRENT_UPDATE'],
  'Chave usada com outro corpo, pedido que não está aprovado/parcialmente recebido, ou corrida');
const E409_LINES = errorEnvelope(409, ['PURCHASE_RECEIPT_CONCURRENT_UPDATE', 'PURCHASE_RECEIPT_STATUS_INVALID', 'PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE'],
  'Versão diferente da que você viu, recebimento já confirmado/cancelado, ou pedido que não recebe mais');
const E409_CONFIRM = errorEnvelope(409, ['PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT', 'PURCHASE_RECEIPT_STATUS_INVALID', 'PURCHASE_RECEIPT_PREVIEW_STALE', 'PURCHASE_RECEIPT_EMPTY',
  'PURCHASE_DIVERGENCE_NOT_ACCEPTED', 'PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE', 'PURCHASE_RECEIPT_ORDER_CHANGED', 'PURCHASE_RECEIPT_CONCURRENT_UPDATE',
  'INVENTORY_LOT_CONFLICT', 'INVENTORY_LOCATION_INACTIVE', 'INVENTORY_CONCURRENT_UPDATE', 'INVENTORY_IDEMPOTENCY_CONFLICT', 'INVENTORY_LEDGER_INCONSISTENT',
  'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE', 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED'],
'Prévia velha, divergência sem aceite (com a lista em details.divergences), outra entrada no pedido depois da conferência, recebimento já confirmado com outra chave, recusa do razão, ou (FIX-O11A) nota do fornecedor que já virou conta pela F4 sem recebimento ligado (details.openNotes; ligar pelo receipt-note-links com confirm), ou (FIX-O13A) PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED: nota do mesmo fornecedor que já entrou no estoque pela entrada por XML depois de este recebimento manual ser aberto (details.enteredNotes com cada nota; receiptId/purchaseOrderId só quando estão ao seu alcance, FIX-O14A R3-B-05, e details.hiddenEnteredNoteRefs conta as notas com referência oculta; saídas: details.cancelPath, ou details.dismissPath com "é outra compra" por quem aprova compras)');
const E409_CANCEL = errorEnvelope(409, ['PURCHASE_RECEIPT_STATUS_INVALID', 'PURCHASE_RECEIPT_CONCURRENT_UPDATE'], 'Recebimento confirmado ou já cancelado (confirmado se corrige pela devolução de compra)');
const E422_START = errorEnvelope(422, ['PURCHASE_RECEIPT_INVALID', 'PURCHASE_RECEIPT_SUPPLIER_MISMATCH', 'PURCHASE_RECEIPT_SUPPLIER_INVALID', 'PURCHASE_RECEIPT_LOCATION_INVALID'],
  'Fornecedor diferente do pedido ou sem papel de fornecedor; depósito inexistente, desativado ou de unidade fora do alcance (mesma resposta)');
const E422_LINES = errorEnvelope(422, ['PURCHASE_RECEIPT_INVALID', 'PURCHASE_RECEIPT_PRODUCT_INVALID', 'PURCHASE_RECEIPT_LINE_INVALID', 'PURCHASE_RECEIPT_LOT_REQUIRED',
  'PURCHASE_RECEIPT_LOT_EXPIRY_REQUIRED', 'PURCHASE_RECEIPT_LOT_NOT_TRACKED', 'PURCHASE_RECEIPT_COST_INVALID'],
'Item que não é produto, linha que não confere com o pedido, lote/validade, ou desconto maior que o valor');
const E422_CONFIRM = errorEnvelope(422, ['PURCHASE_RECEIPT_INVALID', 'PURCHASE_RECEIPT_DIVERGENCE_INVALID'], 'Chave/previewHash fora do formato ou aceite de divergência que não pede aceite');
const E422_REASON = errorEnvelope(422, ['PURCHASE_RECEIPT_INVALID'], 'Motivo vazio ou com mais de 500 caracteres');
const params = idParamsSchema;
const LINE_NOTE = 'Linha: { orderLineId (linha do pedido ou null = item não pedido), productId, qtyMilli (milésimos na unidade de compra), purchaseUnit e conversionFactor4 (×10⁴; iguais aos da linha do pedido), unitPriceCents, discountCents, ipiCents, icmsStCents, lot? { code, expiresOn?, manufacturedOn? }, invoiceTax? { icmsCents, pisCofinsTaxed, ownUse (true = compra para uso da empresa: nenhum crédito automático) } }. invoice? { issuedOn, supplierRegime (normal, simples ou mei) }: os dados da nota de papel; com ela, todo item traz invoiceTax e o servidor abate do custo o crédito de ICMS, PIS e Cofins do regime da empresa, como na entrada por XML; o NCM do cadastro decide se o produto dá crédito de PIS e Cofins. header? { freightCents, insuranceCents, otherCents, discountCents }: só o que não veio por item, rateado pelo líquido (padrão: o que o recebimento já tem). O servidor calcula a quantidade do estoque (multiplyQty) e o custo de aquisição de cada linha (allocatePurchaseCosts) e registra as divergências (a mais, a menos, preço, não pedido).';

const schemas = {
  list: { tags, security, summary: 'Lista os recebimentos de compra', description: 'Query: status, purchaseOrderId, withoutNote (true = só os feitos à mão e confirmados que nunca receberam a nota; cada item traz chargedAmount quando a CBS e o IBS são cobrados por fora), limit (1 a 100, padrão 50), offset. Mais novos primeiro (created_at, id). partial: true quando o perfil vê só os seus.', response: { 200: ok('Recebimentos'), 400: E400, 401: E401, 403: E403_READ } },
  start: { tags, security, summary: 'Inicia um recebimento (idempotente)', description: 'Corpo { idempotencyKey (16 a 128), purchaseOrderId (ou null), supplierPartyId, locationId }. Com pedido: o pedido precisa estar aprovado ou parcialmente recebido e o fornecedor ser o do pedido; as despesas do cabeçalho vêm sugeridas com o que os recebimentos confirmados ainda não levaram. Mesma chave e corpo → 200 com o mesmo; outro corpo → 409.',
    response: { 200: ok('Recebimento (repetição)'), 201: ok('Recebimento iniciado'), 400: E400, 401: E401, 403: E403_CREATE, 404: E404_START, 409: E409_START, 422: E422_START, 503: E503 } },
  get: { tags, security, params, summary: 'Recebimento de compra', description: 'Com os itens, o custo rateado, as divergências (e quem aceitou) e, depois do confirm, o movimento de estoque de cada item.', response: { 200: ok('Recebimento'), 400: E400, 401: E401, 403: E403_READ, 404: E404 } },
  lines: { tags, security, params, summary: 'Registra a conferência', description: `Corpo { expectedVersion, header?, lines (1 a 500) }. ${LINE_NOTE} Produto com lote exige o lote; com validade, a validade.`,
    response: { 200: ok('Recebimento em conferência'), 400: E400, 401: E401, 403: E403_RECORD, 404: E404, 409: E409_LINES, 422: E422_LINES, 503: E503 } },
  preview: { tags, security, params, summary: 'Prévia da entrada no estoque', description: 'acquisitionCredit (fora do hash, só para quem vê custo): se o custo já saiu sem os créditos de imposto ou se faltam os dados da nota; asksPisCofinsBefore: a nota emitida antes desse dia pede pisCofinsTaxed; items: itens que ficaram sem o crédito, com o motivo e o que conferir. chargedAmount (FIX-F6-RISCO, fora do hash): no recebimento feito à mão, sem nota, desde o início da cobrança da CBS no fuso da empresa, avisa que falta o valor cobrado (chargedCents no confirm). stockEffects: quantidade do estoque e custo informado (no previewHash) e o custo médio ESTIMADO na posição de agora (fora do hash, recalculado no confirm). pendingDivergenceIds: divergências que pedem aceite; canAcceptDivergences: se quem pede pode aceitar (purchases.approve). Custo só para quem vê custo (R-F5-08). FIX-O14A (R3-M-02, contagem cega): para quem não aprova inventário, o efeito de produto em contagem cega em qualquer depósito vem sem estimatedAverageCost, com blindCount: true, e o topo com blindCountActive: true. FIX-O14A (R3-B-01, aviso que não bloqueia e fica fora do hash): recebimento manual em rascunho ou conferência, sem nota, cujo fornecedor (mesmo CNPJ, 90 dias) já teve nota que entrou por XML ANTES de ele ser aberto → enteredNotesBefore (nota, chave, emissão, enteredBy; receiptId/purchaseOrderId só se alcançáveis; totalCents só para quem vê custo) e hiddenEnteredNotesBefore (quantas ficaram de fora do seu alcance); mesma mercadoria → cancelar; outra compra → pode confirmar.', response: { 200: ok('Prévia'), 400: E400, 401: E401, 403: E403_READ, 404: E404 } },
  confirm: { tags, security, params, summary: 'Confirma a entrada no estoque', description: 'Corpo { previewHash, idempotencyKey, acceptedDivergenceIds, chargedCents? }. chargedCents (FIX-F6-RISCO): quanto o fornecedor cobrou, com CBS e IBS; só no recebimento feito à mão, sem nota, confirmado desde o início da cobrança da CBS (senão 422). A conta a pagar e a devolução saem por ele, o custo do estoque não muda; sem ele, a conta sai pelo custo e a resposta traz chargedAmount.status = nao_informado. A conta não muda quando a nota é ligada depois. Na mesma transação: razão de estoque (um movimento purchase_receipt por item, lote novo pelo newLot) e pedido (quantidade recebida e situação). Aceitar divergência exige purchases.approve; divergência sem aceite → 409 com a lista; mesma chave → 200 com o mesmo resultado (replayed). FIX-O11A (REQ-F5-011, caminho inverso): recebimento manual cujo fornecedor tem nota recebida que JÁ virou conta a pagar pela tela da F4 e ainda não tem recebimento ligado (emitida até 90 dias antes ou depois) → 409 PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE com details.openNotes [{ id, accessKey, issuedAt, payableDocumentId, totalCents? }] — nada entra no estoque e nenhuma conta nasce. O caminho: POST /api/purchases/receipt-note-links com confirm (confirma e liga, a conta é a da nota) ou, se for outra compra, POST /api/purchases/receipt-note-dismissals (purchases.approve). FIX-O13A (R2-M-01): recebimento manual em conferência, sem pedido e sem nota, cujo fornecedor teve nota que JÁ entrou por XML depois da abertura deste recebimento (emitida até 90 dias antes ou depois) → 409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED com details.enteredNotes [{ id, accessKey, issuedAt, enteredBy, receiptId?, purchaseOrderId?, totalCents? }] (FIX-O14A, R3-B-05: receiptId e purchaseOrderId só quando o recebimento e o pedido da entrada por XML estão ao seu alcance; details.hiddenEnteredNoteRefs conta as notas com referência oculta), cancelPath e dismissPath — nada entra no estoque e nenhuma conta nasce (seria o dobro). O caminho: cancelar este recebimento (a mercadoria já entrou pela nota) ou, se for outra compra, POST /api/purchases/receipt-note-dismissals (purchases.approve). O 403 (editar o recebimento; aceitar divergência) vem antes de qualquer trava (T-O12-02). FIX-O14A (R3-M-02, contagem cega): para quem não aprova inventário, o movimento de produto em contagem cega em qualquer depósito sai sem companyQtyMilli, companyValueCents e averageUnitCost, com blindCount: true.',
    response: { 200: ok('Recebimento confirmado'), 400: E400, 401: E401, 403: E403_CONFIRM, 404: E404, 409: E409_CONFIRM, 422: E422_CONFIRM, 503: E503 } },
  cancel: { tags, security, params, summary: 'Cancela o recebimento', description: 'Corpo { reason }. Só rascunho ou em conferência; o confirmado se corrige pela devolução de compra.', response: { 200: ok('Recebimento cancelado'), 400: E400, 401: E401, 403: E403_RECORD, 404: E404, 409: E409_CANCEL, 422: E422_REASON, 503: E503 } },
} as const;

export async function registerPurchaseReceiptsRoutes(app: FastifyInstance, dependencies: PurchaseReceiptsPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresReceiptBackend(app.database) as ReceiptBackend<unknown>);
  const receipts = new PurchaseReceiptService<unknown>({ backend, ...(dependencies.now ? { now: dependencies.now } : {}), ...(dependencies.payable ? { payable: dependencies.payable } : {}) });
  const sink = dependencies.audit ?? auditSinkOf(app);
  const read = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:read', sink);
  const write = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:write', sink);
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;

  app.get('/api/purchases/receipts', { schema: schemas.list, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const query = listQuery.parse(request.query ?? {});
    const result = await receipts.list(await read(request), {
      ...(query.status ? { status: query.status } : {}),
      ...(query.purchaseOrderId ? { purchaseOrderId: query.purchaseOrderId } : {}),
      ...(query.withoutNote === 'true' ? { withoutNote: true } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.offset !== undefined ? { offset: query.offset } : {}),
    });
    return successResponse(result, request.id);
  });

  app.post('/api/purchases/receipts', { schema: schemas.start, preValidation: purchaseAccessFirst('purchases', 'create') }, async (request, reply) => {
    const body = startBody.parse(request.body);
    const result = await receipts.start(await write(request), { purchaseOrderId: body.purchaseOrderId, supplierPartyId: body.supplierPartyId, locationId: body.locationId },
      body.idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ receipt: result.receipt, replayed: result.replayed }, request.id));
  });

  app.get('/api/purchases/receipts/:id', { schema: schemas.get, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const id = idOf(request);
    return successResponse({ receipt: await receipts.get(await read(request), id) }, request.id);
  });

  app.put('/api/purchases/receipts/:id/lines', { schema: schemas.lines, preValidation: purchaseAccessFirst('purchases', 'edit') }, async (request) => {
    const id = idOf(request);
    const body = linesBody.parse(request.body ?? {});
    const receipt = await receipts.setLines(await write(request), id, body.lines.map(toLine), body.expectedVersion, body.header, body.invoice);
    return successResponse({ receipt }, request.id);
  });

  app.get('/api/purchases/receipts/:id/preview', { schema: schemas.preview, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const id = idOf(request);
    return successResponse(await receipts.preview(await read(request), id), request.id);
  });

  app.post('/api/purchases/receipts/:id/confirm', { schema: schemas.confirm, preValidation: purchaseAccessFirst('purchases', 'edit') }, async (request) => {
    const id = idOf(request);
    const body = confirmBody.parse(request.body ?? {});
    const { chargedCents, ...rest } = body;
    return successResponse(await receipts.confirm(await write(request), id, { ...rest, ...(chargedCents === undefined ? {} : { chargedCents }) }), request.id);
  });

  app.post('/api/purchases/receipts/:id/cancel', { schema: schemas.cancel, preValidation: purchaseAccessFirst('purchases', 'delete') }, async (request) => {
    const id = idOf(request);
    const body = reasonBody.parse(request.body ?? {});
    return successResponse({ receipt: await receipts.cancel(await write(request), id, body.reason) }, request.id);
  });
}
