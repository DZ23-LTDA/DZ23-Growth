import { z } from 'zod';

import { FINANCE_ORIGINS, FINANCE_PAYMENT_METHODS, INSTALLMENT_STATUSES } from '../../../../shared/src/finance.js';
import { MAX_MONEY_CENTS } from '../../../../shared/src/money.js';
import { MAX_ALLOCATION_LINES, MAX_DOCUMENT_INSTALLMENTS, MAX_TITLES_PAGE_SIZE } from '../../finance/ledger/ledger.types.js';

/**
 * F3-B5: validação (zod estrito: campo desconhecido → 400 VALIDATION_ERROR) e documentação OpenAPI da
 * API de títulos. O esquema Fastify só DESCREVE (o OpenAPI); quem valida é o zod, depois do acesso
 * (preValidation). Regras de negócio voltam do serviço do razão (B3) como 4xx com `{ code, message }`.
 */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const COMPETENCE = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/u, 'Use a competência no formato AAAA-MM.');
const INT = z.number().int();
const POSITIVE_CENTS = INT.min(1).max(MAX_MONEY_CENTS);
const CENTS = INT.min(0).max(MAX_MONEY_CENTS);
const RATE_BP = INT.min(0).max(1000);
const REASON = z.string().trim().min(3).max(500);
const idempotencyKey = z.string().trim().min(8).max(200);
const direction = z.enum(['receber', 'pagar']);
const method = z.enum(FINANCE_PAYMENT_METHODS);

export const idParams = z.object({ id: UUID }).strict();
export const attachmentParams = z.object({ id: UUID, attachmentId: UUID }).strict();

const listFilters = {
  direction: direction.optional(),
  status: z.enum([...INSTALLMENT_STATUSES, 'vencida']).optional(),
  dueFrom: DATE.optional(),
  dueTo: DATE.optional(),
  competence: COMPETENCE.optional(),
  categoryId: UUID.optional(),
  costCenterId: UUID.optional(),
  bankAccountId: UUID.optional(),
  origin: z.enum(FINANCE_ORIGINS).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(MAX_TITLES_PAGE_SIZE).default(50),
};
export const listQuery = z.object({ ...listFilters, partyId: UUID.optional() }).strict();
export const partyTitlesQuery = z.object(listFilters).strict();

const installmentsPlan = z.union([
  z.array(z.object({
    dueDate: DATE,
    amountCents: POSITIVE_CENTS,
    discountCents: CENTS.optional(),
    discountUntil: DATE.optional(),
  }).strict()).min(1).max(MAX_DOCUMENT_INSTALLMENTS),
  z.object({
    count: INT.min(1).max(MAX_DOCUMENT_INSTALLMENTS),
    firstDueDate: DATE,
    every: z.union([z.enum(['mes', 'semana', 'quinzena']), z.object({ days: INT.min(1).max(366) }).strict()]),
  }).strict(),
]);

const allocations = z.array(z.object({ categoryId: UUID, costCenterId: UUID.optional(), amountCents: POSITIVE_CENTS }).strict()).min(1).max(MAX_ALLOCATION_LINES);

export const createDocumentBody = z.object({
  idempotencyKey,
  direction,
  partyId: UUID.optional(),
  description: z.string().trim().min(1).max(300),
  documentNumber: z.string().trim().min(1).max(60).optional(),
  competenceDate: DATE,
  ownerId: z.string().trim().min(1).max(200).optional(),
  allocations,
  installments: installmentsPlan,
  fineBp: RATE_BP.optional(),
  interestMonthlyBp: RATE_BP.optional(),
  expectedBankAccountId: UUID.optional(),
  paymentMethod: method.optional(),
  notes: z.string().max(4000).optional(),
  settleNow: z.object({ paidOn: DATE, bankAccountId: UUID, method }).strict().optional(),
}).strict();

export const updateDocumentBody = z.object({
  description: z.string().trim().min(1).max(300).optional(),
  documentNumber: z.string().trim().min(1).max(60).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  competenceDate: DATE.optional(),
  allocations: allocations.optional(),
}).strict();

export const emptyBody = z.object({}).strict().optional();
export const amountDueQuery = z.object({ payDate: DATE.optional() }).strict();

export const settleBody = z.object({
  paidOn: DATE,
  bankAccountId: UUID,
  method,
  principalCents: POSITIVE_CENTS.optional(),
  fineCents: CENTS.optional(),
  interestCents: CENTS.optional(),
  discountCents: CENTS.optional(),
  idempotencyKey,
}).strict();

export const rescheduleBody = z.object({ dueDate: DATE, reason: REASON }).strict();
export const cancelInstallmentsBody = z.object({ installmentIds: z.array(UUID).min(1).max(MAX_DOCUMENT_INSTALLMENTS), reason: REASON }).strict();
export const reverseSettlementBody = z.object({ reason: REASON, idempotencyKey }).strict();

export const renegotiationBody = z.object({
  installmentIds: z.array(UUID).min(1).max(MAX_DOCUMENT_INSTALLMENTS),
  adjustmentCents: INT.min(-MAX_MONEY_CENTS).max(MAX_MONEY_CENTS),
  reason: REASON,
  installments: installmentsPlan,
  idempotencyKey,
}).strict();

export const transferBody = z.object({
  fromAccountId: UUID,
  toAccountId: UUID,
  amountCents: POSITIVE_CENTS,
  transferDate: DATE,
  description: z.string().trim().min(1).max(300),
  idempotencyKey,
}).strict();
export const reverseTransferBody = z.object({ reason: REASON }).strict();

export const suggestionQuery = z.object({
  direction,
  partyId: UUID.optional(),
  description: z.string().trim().min(1).max(300).optional(),
}).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI
 * ---------------------------------------------------------------------------------------------- */

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'FINANCE_PATCH_EMPTY', 'FINANCE_ATTACHMENT_MULTIPART_REQUIRED'], 'Pedido inválido (campo fora do formato, campo desconhecido, nada para alterar ou corpo que não é multipart)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'FINANCE_SCOPE_DENIED'],
  'O perfil não permite a ação na direção do título, o título é de outro dono ("só os seus") ou a conta/centro está fora do escopo do perfil');
const E404 = errorEnvelope(404, ['FINANCE_DOCUMENT_NOT_FOUND', 'FINANCE_INSTALLMENT_NOT_FOUND', 'FINANCE_SETTLEMENT_NOT_FOUND', 'FINANCE_TRANSFER_NOT_FOUND', 'FINANCE_ATTACHMENT_NOT_FOUND'],
  'Não existe nesta empresa ou está fora do que o perfil vê (dono, centro de custo, conta)');
const E409 = errorEnvelope(409, [
  'FINANCE_TITLE_LOCKED_BY_ORIGIN', 'FINANCE_DOCUMENT_HAS_MOVEMENT', 'FINANCE_DOCUMENT_NOT_ACTIVE', 'INSTALLMENT_NOT_OPEN', 'INSTALLMENT_STATUS_INVALID',
  'INSTALLMENT_HAS_SETTLEMENTS', 'SETTLEMENT_ALREADY_REVERSED', 'FINANCE_REVERSAL_OF_REVERSAL', 'FINANCE_TRANSFER_ALREADY_REVERSED', 'FINANCE_ATTACHMENT_LOCKED',
  'FINANCE_INSTALLMENT_ALREADY_RENEGOTIATED', 'FINANCE_IDEMPOTENCY_CONFLICT', 'FINANCE_DUPLICATE_SOURCE', 'INSTALLMENT_IN_PAYMENT_BATCH',
  'INSTALLMENT_IN_SCHEDULED_PAYMENT', 'SETTLEMENT_RECONCILED', 'PRIVACY_LEGAL_HOLD',
], 'A situação do título não permite (origem travada, baixa, estorno, anexo de título baixado; parcela em pagamento agendado de lote; baixa conciliada com o extrato; anexo que precisa ficar guardado por exigência legal)');
const E413 = errorEnvelope(413, ['FINANCE_ATTACHMENT_TOO_LARGE', 'FST_ERR_CTP_BODY_TOO_LARGE'], 'Anexo acima de 10 MB');
const E415 = errorEnvelope(415, ['FINANCE_ATTACHMENT_TYPE_NOT_ALLOWED'], 'O conteúdo do arquivo não é PDF, PNG nem JPEG');
const E422 = errorEnvelope(422, [
  'FINANCE_INPUT_INVALID', 'FINANCE_LEDGER_INVALID', 'FINANCE_REF_NOT_FOUND', 'FINANCE_ALLOCATION_SUM_MISMATCH', 'FINANCE_ALLOCATION_KIND_MISMATCH',
  'FINANCE_INSTALLMENT_SUM_MISMATCH', 'FINANCE_CONSUMER_FINE_LIMIT', 'FINANCE_ORIGIN_RESERVED', 'IDEMPOTENCY_KEY_REUSED', 'SETTLEMENT_EXCEEDS_OPEN',
  'FINANCE_RENEGOTIATION_INVALID', 'FINANCE_BANK_ACCOUNT_INACTIVE', 'FINANCE_BEFORE_OPENING', 'FINANCE_ATTACHMENT_EMPTY', 'FINANCE_TITLES_PAGE_TOO_DEEP',
], 'Regra do lançamento (rateio, parcelas, multa de pessoa física, valor acima do aberto, chave repetida com outro corpo)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED', 'FINANCE_ATTACHMENT_STORAGE_UNAVAILABLE'], 'A trilha ou o armazenamento não respondeu; nada foi gravado');

const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422 };
const write = { 200: ok('Gravado (ou o mesmo de antes, com a mesma chave)'), 201: ok('Criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Finance'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const attachmentParamsDoc = { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, attachmentId: { type: 'string', format: 'uuid' } } } as const;

const VIEW = 'Exige contas a receber: ver OU contas a pagar: ver; depois, ver a direção do título e a visibilidade do perfil (fora → 404).';
const ACTION = (action: string) => `Exige ${action} em contas a receber OU a pagar; depois, ${action} na direção do título (403) e a visibilidade do perfil (fora → 404).`;
const CHARGES = 'Parcela a receber com cobrança viva: a cobrança é cancelada depois do commit. charges[].status: "cancelada" (cancelada/expirada), "encerrada" (era uma tentativa sem resposta do provedor, já resolvida: não havia cobrança viva) ou "falhou" (a cobrança continua viva no provedor; a parcela fica alterada — cancele em Cobranças).';

export const titleSchemas = {
  list: {
    tags, security, summary: 'Lista as parcelas (contas a receber e a pagar) com o documento e os totais do filtro',
    description: `Query: direction, status (aberta|parcial|paga|cancelada|renegociada|vencida), dueFrom, dueTo, competence (AAAA-MM), partyId, categoryId, costCenterId, bankAccountId, origin, q, page, pageSize (até ${MAX_TITLES_PAGE_SIZE}). Totais somam só o visível (partial: true quando o perfil vê só parte). Cada parcela traz paidOn (AAAA-MM-DD da última baixa não estornada, só quando paga; senão null) e createdAt (criação do título, ISO 8601). ${VIEW}`,
    response: read,
  },
  partyTitles: { tags, security, params, summary: 'Títulos de uma pessoa (ficha do cliente/fornecedor)', description: `Mesmos filtros da lista, sem partyId. Substitui GET /api/parties/:id/receivables (sai no C5). ${VIEW}`, response: read },
  createDocument: {
    tags, security, summary: 'Lança título a receber ou a pagar (idempotente)',
    description: `Corpo { idempotencyKey, direction, partyId?, description, documentNumber?, competenceDate, ownerId? (padrão: quem lança), allocations[{ categoryId, costCenterId?, amountCents }], installments ([{ dueDate, amountCents, discountCents?, discountUntil? }] ou { count, firstDueDate, every: mes|semana|quinzena|{days} }), fineBp?, interestMonthlyBp?, expectedBankAccountId?, paymentMethod?, notes?, settleNow?: { paidOn, bankAccountId, method } }. Origem sempre "manual". settleNow exige também editar. ${ACTION('criar')}`,
    response: write,
  },
  getDocument: { tags, security, params, summary: 'Título: parcelas, baixas, rateio, anexos e caminho do histórico', description: `Baixas em conta fora do escopo somem; conta esperada fora vira null. ${VIEW}`, response: read },
  updateDocument: { tags, security, params, summary: 'Altera descrição, número, observação, competência ou rateio do título', description: `Rateio e competência só sem movimento (409). Título de venda/contrato/PDV/comissão: só descrição, número e observação. ${ACTION('editar')}`, response: write },
  cloneDocument: { tags, security, params, summary: 'Rascunho do título para "salvar e criar outro igual" (não grava)', description: ACTION('criar'), response: { ...read, 200: ok('{ draft }') } },
  amountDue: { tags, security, params, summary: 'Quanto pagar da parcela numa data (multa, juros pro rata e desconto; calendário bancário)', description: `Query: payDate (padrão: hoje em Brasília). É o mesmo cálculo que a baixa grava sem valores. ${VIEW}`, response: read },
  settle: { tags, security, params, summary: 'Baixa (total ou parcial) da parcela (idempotente)', description: `Corpo { paidOn, bankAccountId, method, principalCents?, fineCents?, interestCents?, discountCents?, idempotencyKey }. Sem valores: aberto + multa + juros − desconto da data. ${ACTION('editar')}`, response: write },
  reschedule: { tags, security, params, summary: 'Reprograma o vencimento da parcela', description: `Corpo { dueDate, reason }. ${CHARGES} ${ACTION('editar')}`, response: write },
  cancelInstallments: { tags, security, summary: 'Cancela parcelas sem baixa', description: `Corpo { installmentIds, reason }. Com baixa → 409 (estorne antes). ${CHARGES} ${ACTION('excluir')}`, response: write },
  reverseSettlement: { tags, security, params, summary: 'Estorna uma baixa (idempotente)', description: `Corpo { reason, idempotencyKey }. ${ACTION('aprovar')}`, response: write },
  renegotiate: { tags, security, summary: 'Renegocia parcelas em aberto do mesmo cliente/fornecedor (idempotente)', description: `Corpo { installmentIds, adjustmentCents (pode ser negativo), reason, installments, idempotencyKey }. ${CHARGES} ${ACTION('aprovar')}`, response: write },
  transfer: { tags, security, summary: 'Transferência entre contas da empresa (idempotente)', description: 'Corpo { fromAccountId, toAccountId, amountCents, transferDate, description, idempotencyKey }. Exige contas bancárias: criar; as duas contas no escopo do perfil.', response: write },
  reverseTransfer: { tags, security, params, summary: 'Estorna uma transferência', description: 'Corpo { reason }. Exige contas bancárias: aprovar; as duas contas no escopo do perfil.', response: write },
  addAttachment: {
    tags, security, params, summary: 'Anexa PDF, PNG ou JPEG ao título (até 10 MB)', consumes: ['multipart/form-data'],
    description: `multipart/form-data: file (um arquivo). O tipo é conferido pelos primeiros bytes (415 se não for PDF/PNG/JPEG). ${ACTION('editar')}`,
    response: { ...write, 413: E413, 415: E415 },
  },
  getAttachment: { tags, security, params: attachmentParamsDoc, summary: 'Baixa o anexo (com o mesmo acesso do título)', description: VIEW, response: { 200: { description: 'O arquivo (application/pdf, image/png ou image/jpeg)' }, 400: E400, 401: E401, 403: E403, 404: E404, 503: E503 } },
  deleteAttachment: { tags, security, params: attachmentParamsDoc, summary: 'Apaga o anexo (só antes de qualquer baixa do título)', description: `Título que já teve baixa → 409 FINANCE_ATTACHMENT_LOCKED. ${ACTION('editar')}`, response: write },
  suggestCategory: { tags, security, summary: 'Sugere a categoria (mais usada com a pessoa em 12 meses; sem histórico, a regra de conciliação)', description: `Query: direction, partyId?, description?. Só sugestão (nada gravado). ${VIEW}`, response: read },
} as const;
