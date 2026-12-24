import { z } from 'zod';

import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  E401, E403_READ, E403_RECORD, E503, IDEMPOTENCY_KEY, UUID, errorEnvelope, ok, purchaseAccessFirst, purchaseCompanyWideAccessFirst, purchaseContext, security, tags,
} from '../purchases/purchase-http.js';
import {
  PostgresOpenManualReceiptStore, PurchaseCostQueryService, ReceiptNoteLinkService, ReceiptPayableService, postgresPayablesBackend,
} from '../purchases/payables/index.js';
import { PurchaseReceiptService } from '../purchases/receipts/receipt.service.js';
import { postgresReceiptBackend } from '../purchases/receipts/receipt.backend.js';
import { PostgresXmlEntryRepository } from '../purchases/xml-entry/xml-entry.repository.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { OpenManualReceiptStore, ReceiptPayableBackend } from '../purchases/payables/index.js';
import type { ReceiptBackend } from '../purchases/receipts/receipt.backend.js';
import type { ReceiptPayablePort } from '../purchases/receipts/receipt.types.js';
import type { XmlEntryRepository } from '../purchases/xml-entry/xml-entry.repository.js';

/**
 * F5-C4: API da conta a pagar do recebimento e do custo de compra.
 *
 *   POST /api/purchases/receipt-note-links                edit  liga a nota recebida (XML que chega depois) ao recebimento
 *                                                              manual confirmado: sem nova entrada no estoque e sem outra conta
 *                                                              (idempotente pela idempotencyKey; 201, repetição 200). FIX-O11A:
 *                                                              com `confirm`, confirma o recebimento em conferência e liga à nota
 *                                                              numa transação (caminho inverso: nota com conta da F4 antes)
 *   POST /api/purchases/receipt-note-dismissals           approve FIX-O10B: a nota NÃO é destes recebimentos manuais em aberto (outra
 *                                                              compra), com motivo; depois ela entra por XML ou vira conta normalmente
 *   GET  /api/purchases/products/purchase-costs           view  último custo de compra (catálogo) e custo médio (razão) por produto
 *   GET  /api/purchases/costs/alerts                       view  alertas "o custo de compra subiu mais de 10 %" (fonte do sino)
 *
 * A conta a pagar do confirm em si não tem rota: ela nasce no confirm da C2/C3 pela porta (`postgresPurchaseReceiptEffects`,
 * junção do `app.ts`). Inventário de acesso: fragmento `f5-compra-a-pagar`. Custo só para quem pode ver custo (R-F5-08).
 */
export type PurchasePayablesPluginDependencies = {
  /** Recebimento + compras + razão de estoque numa transação. Padrão: Postgres (`app.database`). App de teste: em memória. */
  receiptBackend?: ReceiptBackend<unknown>;
  /** Notas, cadastro, catálogo e o razão da F3. Padrão: Postgres. */
  payablesBackend?: ReceiptPayableBackend<unknown>;
  /** Entradas por nota (C3). Padrão: Postgres. */
  entries?: XmlEntryRepository<unknown>;
  /** FIX-O10B: recebimentos manuais em aberto da nota e a decisão "é outra compra". Padrão: Postgres. */
  openReceipts?: OpenManualReceiptStore<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  now?: () => Date;
  /** FIX-O11A: a porta da C4 no confirm de "confirmar e ligar" (último custo; conta da nota sem conta; caminho inverso). Sem porta: só o estoque. */
  payable?: ReceiptPayablePort<unknown>;
};

const linkConfirmBody = z.object({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia.'), acceptedDivergenceIds: z.array(UUID).max(2000) }).strict();
const linkBody = z.object({ receiptId: UUID, receivedDocumentId: UUID, idempotencyKey: IDEMPOTENCY_KEY, confirm: linkConfirmBody.optional() }).strict();
const dismissBody = z.object({ receivedDocumentId: UUID, receiptIds: z.array(UUID).min(1).max(50), reason: z.string().trim().min(10).max(500) }).strict();
const costsQuery = z.object({
  productIds: z.string().trim().min(1).max(3800).transform((value) => value.split(',').map((item) => item.trim())).pipe(z.array(UUID).min(1).max(100)).describe('De 1 a 100 ids de produto separados por vírgula.'),
}).strict();
const alertsQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }).strict();

/** G-12 (triagem O9): o 200 dos alertas de custo tem forma fechada; `count` é o total visível (o sino mostra este número). */
const costAlertItem = {
  type: 'object',
  required: ['id', 'productId', 'productName', 'receiptId', 'previousCostCents', 'newCostCents', 'increaseBp', 'message', 'createdAt'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', format: 'uuid' }, productId: { type: 'string', format: 'uuid' }, productName: { type: 'string' },
    receiptId: { type: 'string', format: 'uuid', nullable: true, description: 'null para quem vê só os seus' },
    previousCostCents: { type: 'integer', minimum: 1 }, newCostCents: { type: 'integer', minimum: 1 }, increaseBp: { type: 'integer', minimum: 1000 },
    message: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' },
  },
} as const;
const ALERTS_200 = {
  description: 'Alertas',
  type: 'object',
  required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
  additionalProperties: false,
  properties: {
    success: { type: 'boolean', enum: [true] },
    data: {
      type: 'object',
      required: ['items', 'count', 'costVisible'],
      additionalProperties: false,
      properties: {
        items: { type: 'array', items: costAlertItem },
        count: { type: 'integer', minimum: 0, description: 'Total dos alertas visíveis para a pessoa (mesmo recorte de unidade e de custo), independente de limit' },
        costVisible: { type: 'boolean' },
      },
    },
    error: { type: 'null' },
    meta: { type: 'object', additionalProperties: true },
    requestId: { type: 'string' },
    timestamp: { type: 'string', format: 'date-time' },
  },
} as const;

const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Requisição inválida (campo fora do formato ou desconhecido)');
const E404_LINK = errorEnvelope(404, ['PURCHASE_RECEIPT_NOT_FOUND', 'PURCHASE_PAYABLE_NOTE_NOT_FOUND'],
  'Recebimento inexistente ou fora do alcance (outra empresa, unidade, "só os seus"); nota recebida inexistente nesta empresa');
const E409_LINK = errorEnvelope(409, ['PURCHASE_PAYABLE_RECEIPT_NOT_CONFIRMED', 'PURCHASE_PAYABLE_RECEIPT_ALREADY_LINKED', 'PURCHASE_PAYABLE_DUPLICATE',
  'PURCHASE_PAYABLE_IDEMPOTENCY_CONFLICT', 'PURCHASE_PAYABLE_CONCURRENT_UPDATE', 'PURCHASE_PAYABLE_CATEGORY_MISSING', 'PURCHASE_XML_ALREADY_ENTERED', 'PURCHASE_XML_NOT_ENTERABLE',
  'PURCHASE_XML_HOMOLOGATION', 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE', 'PURCHASE_RECEIPT_PREVIEW_STALE', 'PURCHASE_RECEIPT_EMPTY', 'PURCHASE_RECEIPT_STATUS_INVALID',
  'PURCHASE_DIVERGENCE_NOT_ACCEPTED', 'PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE', 'PURCHASE_RECEIPT_ORDER_CHANGED', 'PURCHASE_RECEIPT_CONCURRENT_UPDATE', 'PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT',
  'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED'],
'Sem confirm: recebimento não confirmado ou já com nota, nota já entrada (XML, importação F2-I2 ou outro vínculo), nota e recebimento com contas diferentes, nota cancelada/recusada/de homologação, chave reutilizada ou corrida. Com confirm (o recebimento em conferência é o caso esperado, não erro): as mesmas recusas da nota e da chave, mais as recusas do confirm do recebimento (prévia velha, divergência sem aceite, outra nota com conta da F4, outra nota do fornecedor que já entrou por XML depois da abertura do recebimento — PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED com details.enteredNotes, cancelPath e dismissPath —, recebimento que não está em conferência)');
const E422_LINK = errorEnvelope(422, ['PURCHASE_PAYABLE_INVALID', 'PURCHASE_XML_SUPPLIER_MISMATCH', 'PURCHASE_RECEIPT_INVALID', 'PURCHASE_RECEIPT_DIVERGENCE_INVALID'],
  'Emitente da nota diferente do fornecedor do recebimento, pedido fora do formato ou aceite de divergência que não pede aceite');
const E404_DISMISS = errorEnvelope(404, ['PURCHASE_RECEIPT_NOT_FOUND', 'PURCHASE_PAYABLE_NOTE_NOT_FOUND'],
  'Recebimento inexistente ou fora do alcance (outra empresa ou unidade fora das suas; "só os seus" recebe 403 ACCESS_OWN_ONLY antes); nota recebida inexistente nesta empresa');
const E409_DISMISS = errorEnvelope(409, ['PURCHASE_PAYABLE_CONCURRENT_UPDATE'], 'Corrida com outra operação na mesma nota');
const E422_DISMISS = errorEnvelope(422, ['PURCHASE_PAYABLE_INVALID'], 'Recebimento que não é manual em aberto do fornecedor da nota, ou motivo/lista fora do formato');
const E422_COSTS = errorEnvelope(422, ['PURCHASE_PAYABLE_INVALID'], 'Lista de produtos fora do formato (1 a 100 UUIDs)');

const schemas = {
  link: { tags, security, summary: 'Liga a nota recebida ao recebimento manual (XML que chega depois)',
    description: 'Corpo { receiptId, receivedDocumentId, idempotencyKey (16 a 128), confirm? { previewHash (64 hex), acceptedDivergenceIds } }. Sem confirm, numa transação: a nota travada, o recebimento confirmado de origem manual, a nota passa a ter a conta do recebimento (ou o recebimento a da nota; sem nenhuma, nasce a conta da nota, origem nota_recebida) e a entrada vinculo_recebimento ocupa a chave de acesso (a entrada por XML e a importação F2-I2 da mesma nota passam a recusar). Nada entra no estoque. Contas diferentes nos dois → 409 PURCHASE_PAYABLE_DUPLICATE. Mesma chave e corpo → 200 com o mesmo (replayed). FIX-O11A (caminho inverso): com confirm { previewHash, acceptedDivergenceIds } o recebimento manual EM CONFERÊNCIA é confirmado (a mercadoria entra no estoque, regras do confirm: prévia, aceite com purchases.approve) e ligado à nota na mesma transação; nota que já virou conta pela F4 → o recebimento usa a conta da nota (nenhuma conta nova); confirmed: true na resposta. É o caminho que o 409 PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE do confirm aponta. FIX-O13A (R2-M-01): com confirm, outra nota do mesmo fornecedor que já entrou por XML depois da abertura do recebimento segura o confirm (409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED, como no confirm). FIX-O13A (R2-B-02/T-O12-02): com confirm, o 403 (editar o recebimento; aceitar divergência sem purchases.approve) vem antes de qualquer trava ou conferência da nota.',
    response: { 200: ok('Vínculo (repetição)'), 201: ok('Nota ligada ao recebimento'), 400: E400, 401: E401, 403: E403_RECORD, 404: E404_LINK, 409: E409_LINK, 422: E422_LINK, 503: E503 } },
  dismiss: { tags, security, summary: 'Marca a nota recebida como outra compra (não é dos recebimentos manuais em aberto)',
    description: 'FIX-O10B (M-03). Corpo { receivedDocumentId, receiptIds (1 a 50), reason (10 a 500) }. Só purchases.approve. FIX-O11A: também vale no caminho inverso — o recebimento manual (em conferência) que a nota com conta da F4 segura (409 PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE no confirm) pode ser marcado; depois ele confirma com a conta dele. FIX-O13A: idem para o recebimento em conferência segurado por nota que já entrou por XML (409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED). A nota cujo fornecedor tem recebimento manual confirmado sem nota (até 90 dias antes ou depois da emissão) não entra por XML (409 PURCHASE_XML_OPEN_MANUAL_RECEIPT) nem vira conta pela F4 (409 FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT): o caminho certo é ligar a nota ao recebimento (receipt-note-links). Se a nota é de OUTRA compra, esta rota grava a decisão por par nota × recebimento (repetir não duplica) e a trilha purchases.receipt_note.dismiss. Resposta: dismissedReceiptIds (gravados agora) e remainingOpenReceiptIds (os que ainda seguram a nota, só os visíveis).',
    response: { 200: ok('Decisão gravada (ou já existia)'), 400: E400, 401: E401, 403: E403_RECORD, 404: E404_DISMISS, 409: E409_DISMISS, 422: E422_DISMISS, 503: E503 } },
  costs: { tags, security, summary: 'Custo de compra dos produtos',
    description: 'Query productIds (UUIDs separados por vírgula, 1 a 100). Por produto: lastPurchaseCostCents e lastPurchaseAt (último recebimento confirmado, mais novo; só exibição) e averageUnitCost (custo médio da empresa, do razão de estoque, 4 casas). Produto de outra empresa fica de fora. Sem permissão de ver custo (R-F5-08): só os ids. FIX-O14A (R3-M-02, contagem cega): para quem não aprova inventário, produto em contagem cega em qualquer depósito sai sem averageUnitCost (o último custo de compra fica), com blindCount: true.',
    response: { 200: ok('Custos'), 400: E400, 401: E401, 403: E403_READ, 422: E422_COSTS } },
  alerts: { tags, security, summary: 'Alertas de alta do custo de compra (sino)',
    description: 'Query limit (1 a 100, padrão 50). "Custo de <produto> subiu X%" (mais de 10 % sobre o último custo), um por recebimento e produto, mais novos primeiro (created_at, id). Unidade de negócio: o dono vê todas; os outros, os sem unidade e os das suas unidades. count = total dos alertas visíveis (mesmo recorte), independente de limit. Sem permissão de ver custo: lista vazia e count 0.',
    response: { 200: ALERTS_200, 400: E400, 401: E401, 403: E403_READ } },
} as const;

export async function registerPurchasePayablesRoutes(app: FastifyInstance, dependencies: PurchasePayablesPluginDependencies = {}): Promise<void> {
  let services: { link: ReceiptNoteLinkService<unknown>; costs: PurchaseCostQueryService<unknown> } | undefined;
  // Postgres só quando a rota é usada (o app de teste sem banco registra a rota com a memória).
  const servicesOf = () => {
    if (services) return services;
    const receiptBackend = dependencies.receiptBackend ?? (postgresReceiptBackend(app.database) as ReceiptBackend<unknown>);
    const payablesBackend = dependencies.payablesBackend ?? (postgresPayablesBackend() as ReceiptPayableBackend<unknown>);
    const receipts = new PurchaseReceiptService<unknown>({ backend: receiptBackend, ...(dependencies.now ? { now: dependencies.now } : {}),
      ...(dependencies.payable ? { payable: dependencies.payable } : {}) });
    const payables = new ReceiptPayableService<unknown>({ backend: payablesBackend, ...(dependencies.now ? { now: dependencies.now } : {}) });
    services = {
      link: new ReceiptNoteLinkService<unknown>({ backend: { receipts, entries: dependencies.entries ?? (new PostgresXmlEntryRepository() as XmlEntryRepository<unknown>), payables,
        openReceipts: dependencies.openReceipts ?? (new PostgresOpenManualReceiptStore() as OpenManualReceiptStore<unknown>) }, ...(dependencies.now ? { now: dependencies.now } : {}) }),
      // FIX-O14A (R3-M-02): a porta das contagens cegas do recebimento (sem ela, `null` = falha fechada).
      costs: new PurchaseCostQueryService<unknown>({ backend: { repository: payablesBackend.repository, ledger: receiptBackend.ledger,
        blindCounts: typeof receiptBackend.blindCounts === 'function' ? receiptBackend.blindCounts : null, transaction: (scope, work) => receiptBackend.transaction(scope, work) } }),
    };
    return services;
  };
  const sink = dependencies.audit ?? auditSinkOf(app);
  const read = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:read', sink);
  const write = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:write', sink);

  app.post('/api/purchases/receipt-note-links', { schema: schemas.link, preValidation: purchaseAccessFirst('purchases', 'edit') }, async (request, reply) => {
    const body = linkBody.parse(request.body ?? {});
    const result = await servicesOf().link.link(await write(request), body.receiptId, { receivedDocumentId: body.receivedDocumentId, idempotencyKey: body.idempotencyKey,
      ...(body.confirm ? { confirm: { previewHash: body.confirm.previewHash, acceptedDivergenceIds: body.confirm.acceptedDivergenceIds } } : {}) });
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  // FIX-O10B: decisão da empresa — "só os seus" recebe 403 ACCESS_OWN_ONLY antes do corpo.
  app.post('/api/purchases/receipt-note-dismissals', { schema: schemas.dismiss, preValidation: purchaseCompanyWideAccessFirst('purchases', 'approve') }, async (request) => {
    const body = dismissBody.parse(request.body ?? {});
    return successResponse(await servicesOf().link.dismiss(await write(request), body), request.id);
  });

  // F5-H2: custo de compra e custo médio são da empresa (sem dono por registro) — "só os seus" recebe 403 ACCESS_OWN_ONLY.
  app.get('/api/purchases/products/purchase-costs', { schema: { ...schemas.costs, ...documentQuery(costsQuery) }, preValidation: purchaseCompanyWideAccessFirst('purchases', 'view') }, async (request) => {
    const query = costsQuery.parse(request.query ?? {});
    return successResponse(await servicesOf().costs.productCosts(await read(request), query.productIds), request.id);
  });

  app.get('/api/purchases/costs/alerts', { schema: { ...schemas.alerts, ...documentQuery(alertsQuery) }, preValidation: purchaseCompanyWideAccessFirst('purchases', 'view') }, async (request) => {
    const query = alertsQuery.parse(request.query ?? {});
    return successResponse(await servicesOf().costs.costAlerts(await read(request), query.limit !== undefined ? { limit: query.limit } : {}), request.id);
  });
}
