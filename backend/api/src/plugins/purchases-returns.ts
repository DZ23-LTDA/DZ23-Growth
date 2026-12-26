import { z } from 'zod';

import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  E401, E403_READ, E503, IDEMPOTENCY_KEY, PAGE, QTY_MILLI, REASON, UUID, errorEnvelope, idParams, idParamsSchema, ok, purchaseAccessFirst, purchaseContext, security, tags,
} from '../purchases/purchase-http.js';
import { postgresPurchaseReturnBackend } from '../purchases/returns/return.backend.js';
import { PurchaseReturnService } from '../purchases/returns/return.service.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { PurchaseReturnBackend } from '../purchases/returns/return.backend.js';
import type { PurchaseReturnFinancePort } from '../purchases/returns/return.types.js';

/**
 * F5-C5: API da devolução de compra (mercadoria de um recebimento confirmado que volta ao fornecedor).
 *
 *   GET  /api/purchases/returns            view     lista (unidade de negócio, "só os seus"; receiptId opcional), mais novas primeiro
 *   GET  /api/purchases/returns/:id        view
 *   POST /api/purchases/returns/preview    view     prévia: valor pelo custo da entrada e diferença ESTIMADOS (fora do hash),
 *                                                   disponível, abatimento/crédito estimados, nota fiscal pendente; previewHash
 *   POST /api/purchases/returns            approve  confirma (idempotente pela idempotencyKey; 201, repetição 200)
 *
 * Inventário de acesso: fragmento `f5-devolucao-compra`. Quantidade em milésimos inteiros e dinheiro em centavos inteiros no
 * JSON (zod recusa fração). Junção: `app.ts` chama `registerPurchaseReturnsRoutes(app, purchaseReturns)` depois de
 * `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`), com a porta financeira
 * `postgresPurchaseReturnFinance()` (abatimento no título e crédito do fornecedor; sem porta, nada é lançado no título).
 */
export type PurchaseReturnsPluginDependencies = {
  /** Recebimento + devolução + razão numa transação. Padrão: Postgres (`app.database`). App de teste: `inMemoryPurchaseReturnBackend(...)`. */
  backend?: PurchaseReturnBackend<unknown>;
  /** Efeito no título (junção: `postgresPurchaseReturnFinance()`). Sem porta, a devolução registra `sem_financeiro`. */
  finance?: PurchaseReturnFinancePort<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  now?: () => Date;
};

const lineBody = z.object({ receiptLineId: UUID, qtyMilli: QTY_MILLI }).strict();
const previewBody = z.object({ receiptId: UUID, lines: z.array(lineBody).min(1).max(500) }).strict();
const confirmBody = z.object({
  receiptId: UUID,
  lines: z.array(lineBody).min(1).max(500),
  reason: REASON.optional(),
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia.'),
  idempotencyKey: IDEMPOTENCY_KEY,
}).strict();
const listQuery = z.object({ receiptId: UUID.optional(), ...PAGE }).strict();

const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Requisição inválida (campo fora do formato, fração em milésimos ou campo desconhecido)');
const E403_APPROVE = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'ACCESS_OWN_ONLY'],
  'O perfil não permite devolver compra (purchases.approve)');
const E404 = errorEnvelope(404, ['PURCHASE_RETURN_NOT_FOUND'], 'Devolução não encontrada nesta empresa (ou fora do que o perfil vê: unidade fora do alcance, outro dono com "só os seus")');
const E404_RECEIPT = errorEnvelope(404, ['PURCHASE_RETURN_RECEIPT_NOT_FOUND', 'PURCHASE_RETURN_NOT_FOUND'],
  'Recebimento inexistente ou fora do alcance (outra empresa, unidade, "só os seus"); ou a chave é de uma devolução sua que você não vê mais');
/** A prévia não tem chave de envio: o 404 dela é só o do recebimento (FIX-O6 C-15). */
const E404_PREVIEW = errorEnvelope(404, ['PURCHASE_RETURN_RECEIPT_NOT_FOUND'], 'Recebimento inexistente ou fora do alcance (outra empresa, unidade, "só os seus")');
const E409_PREVIEW = errorEnvelope(409, ['PURCHASE_RETURN_RECEIPT_NOT_CONFIRMED'], 'O recebimento não está confirmado');
const E409_CONFIRM = errorEnvelope(409, ['PURCHASE_RETURN_RECEIPT_NOT_CONFIRMED', 'PURCHASE_RETURN_PREVIEW_STALE', 'PURCHASE_RETURN_IDEMPOTENCY_CONFLICT',
  'PURCHASE_RETURN_CONCURRENT_UPDATE', 'PURCHASE_RETURN_CREDIT_CATEGORY_MISSING', 'INVENTORY_INSUFFICIENT_STOCK', 'INVENTORY_RETURN_EXCEEDS_ORIGINAL', 'INVENTORY_CONCURRENT_UPDATE', 'INVENTORY_IDEMPOTENCY_CONFLICT',
  'INVENTORY_LEDGER_INCONSISTENT', 'INVENTORY_COUNT_IN_PROGRESS'],
'Prévia velha (o recebimento ou as devoluções dele mudaram), chave usada com outro corpo, mercadoria que já saiu do estoque (com o disponível em details) ou corrida; ou INVENTORY_COUNT_IN_PROGRESS (FIX-O15B, Ruling R-O15B-01: contagem cega de um produto da devolução no depósito do recebimento, para quem não aprova inventário: nada é gravado; details { locationId, productIds, blindCount: true }, sem número)');
const E422 = errorEnvelope(422, ['PURCHASE_RETURN_INVALID', 'PURCHASE_RETURN_LINE_INVALID', 'PURCHASE_RETURN_EXCEEDS_RECEIVED'],
  'Linha que não é do recebimento, repetida, ou quantidade que passa do que entrou (somando as devoluções anteriores)');
const params = idParamsSchema;
/** FIX-O16C (T-O15-04, decisão da dona R-O15-RB02): o valor no financeiro não depende da contagem cega de estoque. */
const FINANCE_VALUE_NOTE = 'R-O15-RB02 (decisão da dona): a baixa da conta a pagar e o crédito do fornecedor gerados pela devolução mostram o valor exato a quem tem acesso ao financeiro, mesmo com o produto em contagem cega em outro depósito, porque isso é regido pela permissão financeira (R-F5-20), não pela contagem cega de estoque.';
const LINES_NOTE = 'lines: [{ receiptLineId (linha do recebimento confirmado), qtyMilli (milésimos na unidade do estoque) }], cada linha uma vez.';

const schemas = {
  list: { tags, security, summary: 'Lista as devoluções de compra', description: 'Query: receiptId, limit (1 a 100, padrão 50), offset. Mais novas primeiro (created_at, id). partial: true quando o perfil vê só as suas. FIX-O15B (R4-B-02, hipótese (c)): para quem não aprova inventário, a devolução com produto em contagem cega em qualquer depósito da empresa sai sem valueCents, costDifferenceCents, abatedCents e supplierCreditCents (e a linha sem valueCents e costDifferenceCents), com blindCount: true; terminada a contagem, os valores voltam. ' + FINANCE_VALUE_NOTE,
    response: { 200: ok('Devoluções'), 400: E400, 401: E401, 403: E403_READ } },
  get: { tags, security, params, summary: 'Devolução de compra', description: 'Com as linhas (movimento do razão, valor efetivo e diferença de custo com sinal), o efeito no título e a pendência da nota fiscal. FIX-O15B (R4-B-02, hipótese (c)): para quem não aprova inventário, a devolução com produto em contagem cega em qualquer depósito da empresa sai sem valueCents, costDifferenceCents, abatedCents e supplierCreditCents (e a linha sem valueCents e costDifferenceCents), com blindCount: true; terminada a contagem, os valores voltam. ' + FINANCE_VALUE_NOTE,
    response: { 200: ok('Devolução'), 400: E400, 401: E401, 403: E403_READ, 404: E404 } },
  preview: { tags, security, summary: 'Prévia da devolução de compra', description: `Corpo { receiptId, lines }. ${LINES_NOTE} Devolve o já devolvido e o disponível de cada linha, o valor pelo custo da entrada e a diferença ESTIMADOS (fora do previewHash; recalculados na confirmação; só para quem vê custo), o abatimento e o crédito do fornecedor estimados e fiscalNote (a NF-e de devolução de compra chega em fase futura). Não grava nada. FIX-O14A (R3-M-01, contagem cega): para quem não aprova inventário, a linha de produto em contagem cega no depósito do recebimento sai sem availableQtyMilli e insufficientStock (blindCount: true); em contagem em qualquer depósito da empresa, sem estimatedValueCents e estimatedCostDifferenceCents da linha e, por somarem esses estimados, sem os totais estimados, o abatimento e o crédito estimados do cabeçalho; o topo traz blindCountActive: true. O previewHash não muda. FIX-REV-B (M2): finance.notices (fora do previewHash; ausente quando não há o que avisar) diz quando a conta do fornecedor não fecha com a devolução, com kind (sobra_em_aberto, credito_menor, conta_renegociada ou nota_cobra_mais), cents e message (o que fazer); nada é baixado por conta disso; sem cents e com mensagem sem número para quem não vê custo ou está em contagem cega.`,
    response: { 200: ok('Prévia'), 400: E400, 401: E401, 403: E403_READ, 404: E404_PREVIEW, 409: E409_PREVIEW, 422: E422 } },
  confirm: { tags, security, summary: 'Confirma a devolução de compra', description: `Corpo { receiptId, lines, reason?, previewHash, idempotencyKey (16 a 128) }. ${LINES_NOTE} Na mesma transação: razão de estoque (um purchase_return por linha, pelo custo da entrada, limitado ao valor em estoque) e título (abatimento na parcela em aberto da conta do recebimento pelo valor efetivo; o resto vira crédito do fornecedor). Mesma chave e corpo → 200 com o mesmo (replayed); outro corpo → 409. FIX-O14A (R3-M-01): para quem não aprova inventário, o 409 INVENTORY_INSUFFICIENT_STOCK de produto em contagem cega vem com mensagem genérica e details sem availableQtyMilli, com blindCount: true. FIX-O15B (R4-B-02, Ruling R-O15B-01): com contagem cega ativa (aberta, contando ou em revisão) de um produto da devolução no depósito do recebimento, quem não aprova inventário recebe 409 INVENTORY_COUNT_IN_PROGRESS ANTES de gravar (depois do 404 e do 403; mensagem pt-BR: a devolução fica parada até a contagem terminar; details { locationId, productIds, blindCount: true }, sem número); a repetição com a mesma chave de uma devolução já confirmada devolve a gravada (200). Quem aprova inventário e o dono seguem normalmente. Com o produto em contagem cega em qualquer depósito da empresa, para quem não aprova inventário, a devolução (201, repetição, GET e lista) sai sem valueCents e costDifferenceCents da linha e sem valueCents, costDifferenceCents, abatedCents e supplierCreditCents do cabeçalho (o valor é limitado ao valor em estoque da empresa), com blindCount: true. ${FINANCE_VALUE_NOTE}`,
    response: { 200: ok('Devolução (repetição)'), 201: ok('Devolução confirmada'), 400: E400, 401: E401, 403: E403_APPROVE, 404: E404_RECEIPT, 409: E409_CONFIRM, 422: E422, 503: E503 } },
} as const;

/** Os schemas das rotas (a fonte do OpenAPI), expostos para o teste de contrato. */
export const purchaseReturnsRouteSchemas = schemas;

export async function registerPurchaseReturnsRoutes(app: FastifyInstance, dependencies: PurchaseReturnsPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresPurchaseReturnBackend(app.database) as PurchaseReturnBackend<unknown>);
  const returns = new PurchaseReturnService<unknown>({ backend, ...(dependencies.finance ? { finance: dependencies.finance } : {}), ...(dependencies.now ? { now: dependencies.now } : {}) });
  const sink = dependencies.audit ?? auditSinkOf(app);
  const read = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:read', sink);
  const write = (request: FastifyRequest) => purchaseContext(request, 'workspace:data:write', sink);

  app.get('/api/purchases/returns', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const query = listQuery.parse(request.query ?? {});
    const result = await returns.list(await read(request), {
      ...(query.receiptId ? { receiptId: query.receiptId } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.offset !== undefined ? { offset: query.offset } : {}),
    });
    return successResponse(result, request.id);
  });

  app.get('/api/purchases/returns/:id', { schema: { ...schemas.get, ...documentParams(idParams) }, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const id = idParams.parse(request.params ?? {}).id;
    return successResponse({ purchaseReturn: await returns.get(await read(request), id) }, request.id);
  });

  app.post('/api/purchases/returns/preview', { schema: schemas.preview, preValidation: purchaseAccessFirst('purchases', 'view') }, async (request) => {
    const body = previewBody.parse(request.body ?? {});
    return successResponse(await returns.preview(await read(request), body), request.id);
  });

  app.post('/api/purchases/returns', { schema: schemas.confirm, preValidation: purchaseAccessFirst('purchases', 'approve') }, async (request, reply) => {
    const body = confirmBody.parse(request.body ?? {});
    const result = await returns.confirm(await write(request), { receiptId: body.receiptId, lines: body.lines, previewHash: body.previewHash,
      idempotencyKey: body.idempotencyKey, ...(body.reason !== undefined ? { reason: body.reason } : {}) });
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });
}
