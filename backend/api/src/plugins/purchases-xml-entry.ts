import { z } from 'zod';

import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  DATE, E401, E403_CREATE, E403_READ, E503, IDEMPOTENCY_KEY, UUID, errorEnvelope, ok, purchaseCompanyWideAccessFirst, purchaseContext, security, tags,
} from '../purchases/purchase-http.js';
import { PurchaseXmlEntryService } from '../purchases/xml-entry/xml-entry.service.js';
import { postgresXmlEntryBackend } from '../purchases/xml-entry/xml-entry.backend.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { ReceiptPayablePort } from '../purchases/receipts/receipt.types.js';
import type { XmlEntryBackend, XmlEntryChoiceInput } from '../purchases/xml-entry/xml-entry.service.js';

/**
 * F5-C3: API da entrada de compra pelo XML da nota recebida (uma entrada por nota).
 *
 *   POST /api/purchases/xml-entries/preview                  create  prévia (sem gravar): itens, sugestões, custo do XML,
 *                                                                    divergências com o pedido e previewHash
 *   POST /api/purchases/xml-entries                          create  confirma (idempotente pela idempotencyKey; 201, repetição 200)
 *   GET  /api/purchases/xml-entries/:receivedDocumentId      view    situação da nota (já entrou? por onde? pode entrar?)
 *
 * Inventário de acesso: fragmento `f5-entrada-xml`. Quantidade em milésimos inteiros e dinheiro em centavos inteiros no
 * JSON (zod recusa fração). Junção: `app.ts` chama `registerPurchaseXmlEntryRoutes(app, purchaseXmlEntry)` depois de
 * `registerPurchaseReceiptsRoutes` (usa `app.access`, `app.auditTrail` e o armazenamento `app.storage` para o XML guardado).
 */
export type PurchaseXmlEntryPluginDependencies = {
  /** Recebimento + razão + nota + entrada numa transação. Padrão: Postgres (`app.database`, XML do `app.storage`). App de teste: `inMemoryXmlEntryBackend(...)`. */
  backend?: XmlEntryBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** Armazenamento do XML guardado (padrão: `app.storage`, se registrado). */
  storage?: { getObject(key: string): Promise<{ body: Uint8Array }> };
  /** Conta a pagar do recebimento (a C4 liga; a mesma porta do recebimento). */
  payable?: ReceiptPayablePort<DatabaseTransaction>;
  now?: () => Date;
};

const FACTOR4 = z.number().int().positive().max(9_999_999_999);
const lotBody = z.object({ code: z.string().trim().min(1).max(60), expiresOn: DATE.optional(), manufacturedOn: DATE.optional() }).strict();
const choiceBody = z.object({
  xmlItem: z.number().int().min(1).max(990),
  productId: UUID,
  orderLineId: UUID.nullable().optional(),
  conversionFactor4: FACTOR4,
  saveLink: z.boolean().optional(),
  newLot: lotBody.optional(),
  ownUse: z.boolean().optional(),
}).strict();
const previewShape = {
  receivedDocumentId: UUID,
  locationId: UUID,
  purchaseOrderId: UUID.nullable().optional(),
  choices: z.array(choiceBody).max(990).optional(),
};
const previewBody = z.object(previewShape).strict();
const confirmBody = z.object({
  ...previewShape,
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia.'),
  idempotencyKey: IDEMPOTENCY_KEY,
  acceptedDivergenceIds: z.array(UUID).max(4000).optional(),
  acceptedReviewIds: z.array(z.string().regex(/^[A-Z0-9_]{1,60}(:\d{1,3})?$/u, 'acceptedReviewIds: use os ids da prévia.')).max(4000).optional(),
}).strict();
const statusParams = z.object({ receivedDocumentId: UUID }).strict();

type ChoiceBody = z.infer<typeof choiceBody>;
function toChoice(choice: ChoiceBody): XmlEntryChoiceInput {
  return {
    xmlItem: choice.xmlItem, productId: choice.productId, conversionFactor4: choice.conversionFactor4,
    ...(choice.orderLineId !== undefined ? { orderLineId: choice.orderLineId } : {}),
    ...(choice.saveLink !== undefined ? { saveLink: choice.saveLink } : {}),
    ...(choice.newLot ? { newLot: { code: choice.newLot.code, ...(choice.newLot.expiresOn ? { expiresOn: choice.newLot.expiresOn } : {}),
      ...(choice.newLot.manufacturedOn ? { manufacturedOn: choice.newLot.manufacturedOn } : {}) } } : {}),
    ...(choice.ownUse !== undefined ? { ownUse: choice.ownUse } : {}),
  };
}

const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Requisição inválida (campo fora do formato, fração em milésimos/centavos ou campo desconhecido)');
const E403_CONFIRM = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil não permite dar entrada por XML (purchases.create) ou, com aceite de divergência, não permite aprovar (purchases.approve)');
const E404 = errorEnvelope(404, ['PURCHASE_XML_DOCUMENT_NOT_FOUND', 'PURCHASE_ORDER_NOT_FOUND', 'PURCHASE_RECEIPT_NOT_FOUND'],
  'Nota recebida inexistente nesta empresa (ou de outra empresa); pedido fora do alcance (unidade, "só os seus")');
const E409 = errorEnvelope(409, ['PURCHASE_XML_HOMOLOGATION', 'PURCHASE_XML_NOT_ENTERABLE', 'PURCHASE_XML_ALREADY_ENTERED', 'PURCHASE_XML_UNAVAILABLE',
  'PURCHASE_XML_PREVIEW_STALE', 'PURCHASE_XML_IDEMPOTENCY_CONFLICT', 'PURCHASE_XML_CONCURRENT_UPDATE', 'PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE', 'PURCHASE_RECEIPT_ORDER_CHANGED',
  'PURCHASE_DIVERGENCE_NOT_ACCEPTED', 'PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT', 'PURCHASE_RECEIPT_CONCURRENT_UPDATE', 'INVENTORY_LOT_CONFLICT', 'INVENTORY_LOCATION_INACTIVE',
  'INVENTORY_CONCURRENT_UPDATE', 'INVENTORY_IDEMPOTENCY_CONFLICT', 'INVENTORY_LEDGER_INCONSISTENT', 'PURCHASE_XML_OPEN_MANUAL_RECEIPT', 'PURCHASE_XML_REVIEW_REQUIRED'],
'Nota de homologação, cancelada/denegada/recusada, já entrada (uma entrada por nota), sem XML guardado, prévia velha, chave reutilizada, divergência sem aceite (lista em details.divergences), nota do fornecedor com recebimento manual em aberto (PURCHASE_XML_OPEN_MANUAL_RECEIPT: ligue a nota ao recebimento ou marque “é outra compra”; details.openReceipts, hiddenCount, linkPath, dismissPath) ou recusa do razão');
const E422 = errorEnvelope(422, ['PURCHASE_XML_REQUEST_INVALID', 'PURCHASE_XML_INVALID', 'PURCHASE_XML_SUPPLIER_MISMATCH', 'PURCHASE_XML_SUPPLIER_NOT_FOUND', 'PURCHASE_XML_ITEM_UNMATCHED',
  'PURCHASE_XML_CHOICE_INVALID', 'PURCHASE_RECEIPT_INVALID', 'PURCHASE_RECEIPT_LOCATION_INVALID', 'PURCHASE_RECEIPT_SUPPLIER_INVALID', 'PURCHASE_RECEIPT_SUPPLIER_MISMATCH',
  'PURCHASE_RECEIPT_PRODUCT_INVALID', 'PURCHASE_RECEIPT_LINE_INVALID', 'PURCHASE_RECEIPT_LOT_REQUIRED', 'PURCHASE_RECEIPT_LOT_EXPIRY_REQUIRED', 'PURCHASE_RECEIPT_LOT_NOT_TRACKED',
  'PURCHASE_RECEIPT_DIVERGENCE_INVALID'],
'XML fora do formato, emitente diferente do fornecedor do pedido, emitente sem cadastro de fornecedor, item sem produto, escolha inválida, depósito inexistente ou de unidade fora do alcance (mesma resposta)');
const CHOICE_NOTE = 'choices?: [{ xmlItem (nItem), productId, orderLineId? (ausente = a linha do pedido do mesmo produto, unidade e fator; null = nenhuma), conversionFactor4 (×10⁴; "CX com 12" = 120000), saveLink? (grava o vínculo fornecedor × cProd × uCom), newLot? { code, expiresOn?, manufacturedOn? } (produto com lote e XML sem rastro), ownUse? (true = compra para uso da empresa: nenhum crédito de imposto sai do custo) }] — sem escolha vale a sugestão.';

const schemas = {
  preview: { tags, security, summary: 'Prévia da entrada por XML da nota recebida',
    description: `Corpo { receivedDocumentId, locationId, purchaseOrderId?, ${CHOICE_NOTE} }. Devolve, por item, a sugestão de vínculo (vinculo_salvo > gtin > codigo_fornecedor > pedido > nenhum), a quantidade do estoque convertida, o custo de aquisição do XML rateado (vProd − vDesc + vFrete + vSeg + vOutro + vIPI + vICMSST) e o custo médio ESTIMADO (fora do hash, R-F5-04); itens sem produto (bloqueiam), divergências com o pedido (regras da C2), a conta a pagar que a nota já tem e o previewHash. Custo só para quem vê custo (R-F5-08). Não grava nada. creditNote { reason, message } no item que ficou sem um crédito que a compra comum daria (produto com PIS e Cofins pagos na fábrica, bebida, NCM ausente ou duvidoso, uso da empresa), com o que conferir. JUNCAO-O13 (aviso da R2-M-01, fora do hash): manualReceiptsInReview [{ id, status (rascunho | em_conferencia), openedAt, purchaseOrderId }] lista os recebimentos manuais ainda abertos, sem nota, do fornecedor emitente (que a pessoa vê; hiddenManualReceiptsInReview conta os demais) — se esta nota entrar agora, o confirm deles recusa com 409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED (entrada e conta em dobro). Confira se a mercadoria é a mesma antes de dar entrada. Com pedido na entrada e no recebimento, o recebimento não aparece (o pedido já confere). FIX-O14A (R3-M-02, contagem cega): para quem não aprova inventário, o item de produto em contagem cega em qualquer depósito sai sem o custo médio estimado (blindCount: true) e o topo traz blindCountActive: true. FIX-CUSTO-2027 (nota emitida desde o início da cobrança da CBS): reform traz o tratamento da CBS e do IBS pelo regime do estabelecimento (credito_a_confirmar | soma_ao_custo), amountDue { cents, source: vnftot | calculado } (o valor cobrado, que vira a conta a pagar), totals e reviews [{ id, code, blocking, xmlItem, message, expectedCents?, foundCents? }]; pendingReviewIds são as conferências que travam a confirmação até o aceite. Cada linha traz reform com os impostos, o que somou ao custo e o crédito a confirmar (não é saldo disponível). Nota de 2026: sem esses campos.`,
    response: { 200: ok('Prévia'), 400: E400, 401: E401, 403: E403_CREATE, 404: E404, 409: E409, 422: E422 } },
  confirm: { tags, security, summary: 'Confirma a entrada por XML (uma por nota)',
    description: `Corpo { receivedDocumentId, locationId, purchaseOrderId?, choices?, previewHash, idempotencyKey (16 a 128), acceptedDivergenceIds?, acceptedReviewIds? (as conferências de imposto da nota com CBS e IBS cobrados, reform.pendingReviewIds da prévia; faltando alguma → 409 PURCHASE_XML_REVIEW_REQUIRED com details.reviews) }. Numa transação: a nota travada, o recebimento de origem xml (C2) com as linhas e o custo do XML, o razão (purchase_receipt por linha, lote do rastro), o pedido e a entrada da nota (uma por chave de acesso, entre a entrada por XML e a importação de produtos F2-I2). A conta a pagar que a nota já tem é reaproveitada; a C3 não cria título. Mesma chave e corpo → 200 com o mesmo resultado (replayed). FIX-O14A (R3-M-02): para quem não aprova inventário, o movimento de produto em contagem cega sai sem companyQtyMilli, companyValueCents e averageUnitCost, com blindCount: true.`,
    response: { 200: ok('Entrada (repetição)'), 201: ok('Entrada confirmada'), 400: E400, 401: E401, 403: E403_CONFIRM, 404: E404, 409: E409, 422: E422, 503: E503 } },
  status: { tags, security, summary: 'Situação da nota para a entrada por XML',
    description: 'Já entrou? Por onde (entrada_xml, importacao_produtos, vinculo_recebimento)? Pode entrar (ou o motivo)? O recebimento ligado só aparece para quem o vê.',
    params: { type: 'object', properties: { receivedDocumentId: { type: 'string', format: 'uuid' } } },
    response: { 200: ok('Situação'), 400: E400, 401: E401, 403: E403_READ, 404: E404 } },
} as const;

export async function registerPurchaseXmlEntryRoutes(app: FastifyInstance, dependencies: PurchaseXmlEntryPluginDependencies = {}): Promise<void> {
  let service: PurchaseXmlEntryService<unknown> | undefined;
  // Postgres só quando a rota é usada (o app de teste sem banco registra a rota com a memória).
  const serviceOf = () => service ??= new PurchaseXmlEntryService<unknown>({
    backend: dependencies.backend ?? (postgresXmlEntryBackend(app.database, {
      storage: dependencies.storage ?? (app.hasDecorator('storage') ? { getObject: (key: string) => app.storage.getObject(key) } : undefined),
      ...(dependencies.payable ? { payable: dependencies.payable } : {}),
      ...(dependencies.now ? { now: dependencies.now } : {}),
    }) as XmlEntryBackend<unknown>),
  });
  const sink = dependencies.audit ?? auditSinkOf(app);
  const read = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:read', sink);
  const write = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:write', sink);

  // F5-H2: a nota recebida chega pela distribuição DF-e, sem dono na empresa — "só os seus" recebe 403 ACCESS_OWN_ONLY.
  app.post('/api/purchases/xml-entries/preview', { schema: schemas.preview, preValidation: purchaseCompanyWideAccessFirst('purchases', 'create') }, async (request) => {
    const body = previewBody.parse(request.body ?? {});
    const preview = await serviceOf().preview(await read(request), {
      receivedDocumentId: body.receivedDocumentId, locationId: body.locationId,
      ...(body.purchaseOrderId !== undefined ? { purchaseOrderId: body.purchaseOrderId } : {}),
      ...(body.choices ? { choices: body.choices.map(toChoice) } : {}),
    });
    return successResponse({ preview }, request.id);
  });

  app.post('/api/purchases/xml-entries', { schema: schemas.confirm, preValidation: purchaseCompanyWideAccessFirst('purchases', 'create') }, async (request, reply) => {
    const body = confirmBody.parse(request.body ?? {});
    const result = await serviceOf().confirm(await write(request), {
      receivedDocumentId: body.receivedDocumentId, locationId: body.locationId, previewHash: body.previewHash, idempotencyKey: body.idempotencyKey,
      ...(body.purchaseOrderId !== undefined ? { purchaseOrderId: body.purchaseOrderId } : {}),
      ...(body.choices ? { choices: body.choices.map(toChoice) } : {}),
      ...(body.acceptedDivergenceIds ? { acceptedDivergenceIds: body.acceptedDivergenceIds } : {}),
      ...(body.acceptedReviewIds ? { acceptedReviewIds: body.acceptedReviewIds } : {}),
    });
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  app.get('/api/purchases/xml-entries/:receivedDocumentId', { schema: schemas.status, preValidation: purchaseCompanyWideAccessFirst('purchases', 'view') }, async (request) => {
    const { receivedDocumentId } = statusParams.parse(request.params ?? {});
    return successResponse({ status: await serviceOf().status(await read(request), receivedDocumentId) }, request.id);
  });
}
