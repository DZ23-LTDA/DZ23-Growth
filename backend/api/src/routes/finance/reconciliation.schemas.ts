import { z } from 'zod';

import { MAX_MONEY_CENTS } from '../../../../shared/src/money.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';
import { MAX_BATCH_ITEMS } from '../../banking/reconciliation/reconciliation.service.js';

/**
 * F3-D5: validação (zod estrito: campo desconhecido → 400 VALIDATION_ERROR) e documentação OpenAPI da API
 * de conciliação e regras. O esquema Fastify só DESCREVE; quem valida é o zod, DEPOIS do acesso
 * (preValidation). As regras de negócio (soma, motivo de desfazer 5–500, baixa já existente…) voltam do
 * serviço da D4 como 4xx com `{ code, message, details }`.
 */

export const MAX_RECONCILIATION_PAGE_SIZE = 100;

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.').refine(isValidIsoDate, 'Data inválida (AAAA-MM-DD).');
const INT = z.number().int();
const POSITIVE_CENTS = INT.min(1).max(MAX_MONEY_CENTS);
const CENTS = INT.min(0).max(MAX_MONEY_CENTS);
const idempotencyKey = z.string().trim().min(8).max(200);
const direction = z.enum(['receber', 'pagar']);
const companyId = z.string().trim().min(1).max(200).optional();

/** Id que vai ao serviço: fora do formato responde 404 (como o inexistente), não 400. */
const LOOSE_ID = z.string().max(100);

export const listQuery = z.object({
  companyId,
  bankAccountId: z.string().max(100).optional(),
  status: z.enum(['pendente', 'conciliada', 'ignorada']).optional(),
  from: DATE.optional(),
  to: DATE.optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(MAX_RECONCILIATION_PAGE_SIZE).default(50),
}).strict();

export const summaryQuery = z.object({ companyId, bankAccountId: z.string().min(1).max(100) }).strict();

const installment = z.object({
  installmentId: UUID,
  principalCents: POSITIVE_CENTS,
  fineCents: CENTS.optional(),
  interestCents: CENTS.optional(),
  discountCents: CENTS.optional(),
}).strict();

export const confirmBody = z.object({
  transactionId: LOOSE_ID,
  kind: z.enum(['baixa_existente', 'baixa_nova']),
  settlementIds: z.array(UUID).min(1).max(20).optional(),
  installments: z.array(installment).min(1).max(360).optional(),
  learnRule: z.boolean().optional(),
  idempotencyKey,
}).strict();

export const createTitleBody = z.object({
  transactionId: LOOSE_ID,
  partyId: UUID.optional(),
  categoryId: UUID,
  costCenterId: UUID.optional(),
  description: z.string().trim().min(1).max(300),
  learnRule: z.boolean().optional(),
  ruleId: UUID.optional(),
  idempotencyKey,
}).strict();

export const transferBody = z.object({ transactionId: LOOSE_ID, counterpartTransactionId: LOOSE_ID, idempotencyKey }).strict();

export const ignoreBody = z.object({ transactionId: LOOSE_ID, reason: z.string().trim().min(3).max(500) }).strict();

export const batchBody = z.object({
  items: z.array(z.object({ transactionId: LOOSE_ID, suggestionIndex: INT.min(0).max(50) }).strict()).min(1).max(MAX_BATCH_ITEMS),
}).strict();

export const idParams = z.object({ id: LOOSE_ID }).strict();

/** Motivo opcional no zod: ausente/curto/longo → 422 RECONCILIATION_UNDO_REASON_REQUIRED pelo serviço. */
export const undoBody = z.object({ reason: z.string().max(2000).optional() }).strict();

export const rulesQuery = z.object({
  companyId,
  active: z.enum(['true', 'false']).optional(),
  direction: direction.optional(),
}).strict();

export const createRuleBody = z.object({
  idempotencyKey,
  matchText: z.string().max(400),
  direction,
  bankAccountId: z.string().max(100).optional(),
  amountMinCents: POSITIVE_CENTS.optional(),
  amountMaxCents: POSITIVE_CENTS.optional(),
  partyId: UUID.optional(),
  categoryId: UUID,
  costCenterId: UUID.optional(),
  action: z.enum(['sugerir', 'conciliar_automatico']).optional(),
}).strict();

export const patchRuleBody = z.object({
  matchText: z.string().max(400).optional(),
  bankAccountId: z.string().max(100).nullable().optional(),
  amountMinCents: POSITIVE_CENTS.nullable().optional(),
  amountMaxCents: POSITIVE_CENTS.nullable().optional(),
  partyId: UUID.nullable().optional(),
  categoryId: UUID.optional(),
  costCenterId: UUID.nullable().optional(),
  action: z.enum(['sugerir', 'conciliar_automatico']).optional(),
}).strict().refine((value) => Object.values(value).some((entry) => entry !== undefined), 'Envie ao menos um campo para alterar.');

export const emptyBody = z.object({}).strict();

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
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato, campo desconhecido, nada para alterar)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'FINANCE_SCOPE_DENIED', 'RECONCILIATION_GLOBAL_RULE_DENIED'],
  'O perfil não tem a ação na conciliação, o título/centro de custo está fora do escopo do perfil, ou a regra é sem conta (global) e o perfil não vê todas as contas');
const E404 = errorEnvelope(404, ['FINANCE_BANK_ACCOUNT_NOT_FOUND', 'RECONCILIATION_TRANSACTION_NOT_FOUND', 'RECONCILIATION_NOT_FOUND', 'RECONCILIATION_RULE_NOT_FOUND'],
  'Não existe nesta empresa ou a conta está fora do escopo de contas do perfil (mesma resposta)');
const E409 = errorEnvelope(409, [
  'RECONCILIATION_ALREADY_RECONCILED', 'RECONCILIATION_DUPLICATE_RECONCILED', 'RECONCILIATION_EXISTING_SETTLEMENT', 'RECONCILIATION_SETTLEMENT_UNAVAILABLE',
  'RECONCILIATION_ALREADY_UNDONE', 'RECONCILIATION_SUGGESTION_NOT_FOUND', 'RECONCILIATION_RULE_DUPLICATE', 'SETTLEMENT_ALREADY_REVERSED', 'FINANCE_TRANSFER_ALREADY_REVERSED',
  'INSTALLMENT_IN_SCHEDULED_PAYMENT',
], 'A situação da linha, da baixa ou da regra não permite (já conciliada, baixa já ligada, regra repetida; parcela em pagamento agendado de lote)');
const E422 = errorEnvelope(422, [
  'RECONCILIATION_INPUT_INVALID', 'RECONCILIATION_AMOUNT_MISMATCH', 'RECONCILIATION_DIRECTION_MISMATCH', 'RECONCILIATION_TRANSFER_INVALID',
  'RECONCILIATION_UNDO_REASON_REQUIRED', 'RECONCILIATION_RULE_TEXT_INVALID', 'IDEMPOTENCY_KEY_REUSED', 'FINANCE_BANK_ACCOUNT_INACTIVE', 'FINANCE_INPUT_INVALID',
], 'Regra da conciliação (soma ≠ valor da linha — details traz expectedCents/informedCents/differenceCents —, direção, motivo, texto da regra, chave repetida)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha não gravou; nada foi gravado');

const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };
const write = { 200: ok('Gravado (ou o mesmo de antes, com a mesma chave)'), 201: ok('Criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Finance'];
const params = { type: 'object', properties: { id: { type: 'string', description: 'UUID' } } } as const;
const query = (properties: Record<string, { type: 'string'; description?: string }>) => ({ type: 'object', properties: { ...properties, companyId: { type: 'string' } } } as const);

const SCOPE = 'Escopo de CONTA do perfil em tudo: linha, conta ou regra de conta fora do escopo responde 404 (como inexistente).';
const GLOBAL_RULE = 'Regra sem conta (global) vale para TODAS as contas: criar, alterar, desativar ou tornar global exige ver todas as contas (senão 403 '
  + 'RECONCILIATION_GLOBAL_RULE_DENIED); quem vê só algumas contas lê a regra global, mas não a muda.';

export const reconciliationSchemas = {
  list: {
    tags, security, summary: 'Linhas do extrato para conciliar, com sugestões (pendentes) e a trilha (o que foi feito, por quem e quando)',
    description: `Query: bankAccountId, status (pendente|conciliada|ignorada), from, to (data do lançamento), page, pageSize (1–${MAX_RECONCILIATION_PAGE_SIZE}, padrão 50). `
      + 'Mais novo primeiro. suggestions só nas pendentes (ordenadas, a 1ª é a melhor; o lote escolhe pela posição). trail: conciliações da linha, '
      + `a mais nova primeiro, com undone { reason, at, by } quando desfeita. Exige conciliação: ver. ${SCOPE}`,
    querystring: query({ bankAccountId: { type: 'string' }, status: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, page: { type: 'string' }, pageSize: { type: 'string' } }),
    response: { ...read, 422: E422 },
  },
  summary: {
    tags, security, summary: 'Resumo da conciliação da conta: pendências e saldo do extrato × saldo do razão',
    description: '{ bankAccountId, pendingCount, pendingInCents, pendingOutCents (positivo), statementBalanceCents | null, statementBalanceOn | null, ledgerBalanceCents, '
      + 'ledgerBalanceOn, differenceCents | null }. Saldo do extrato = o MAIS RECENTE informado (saldo do OFX na importação ou saldo depois da linha do Open Finance); '
      + 'o razão é calculado na MESMA data (saldo inicial + caixa da conta inteira); differenceCents = extrato − razão. Exige conciliação: ver. ' + SCOPE,
    querystring: query({ bankAccountId: { type: 'string', description: 'obrigatório' } }),
    response: read,
  },
  confirm: {
    tags, security, summary: 'Concilia a linha com baixa que já existe (liga) ou com baixa nova das parcelas (idempotente)',
    description: 'Corpo { transactionId, kind: baixa_existente|baixa_nova, settlementIds? (baixa_existente), installments? [{ installmentId, principalCents, fineCents?, interestCents?, discountCents? }] '
      + '(baixa_nova), learnRule?, idempotencyKey }. Soma ≠ valor da linha → 422 RECONCILIATION_AMOUNT_MISMATCH. Dinheiro que já tem baixa → 409 (ligue a existente). '
      + `Exige conciliação: criar. ${SCOPE}`,
    response: write,
  },
  createTitle: {
    tags, security, summary: 'Cria o título da linha (tarifa, despesa ou receita sem título) e concilia (idempotente)',
    description: `Corpo { transactionId, categoryId, description, partyId?, costCenterId?, ruleId?, learnRule?, idempotencyKey }. learnRule aprende a regra "sugerir". Exige conciliação: criar. ${SCOPE}`,
    response: write,
  },
  transfer: {
    tags, security, summary: 'Concilia duas linhas (saída e entrada, mesmo valor, contas diferentes) como transferência entre contas (idempotente)',
    description: `Corpo { transactionId, counterpartTransactionId, idempotencyKey }. As duas contas no escopo. Exige conciliação: criar. ${SCOPE}`,
    response: write,
  },
  ignore: {
    tags, security, summary: 'Ignora a linha do extrato (com motivo)',
    description: `Corpo { transactionId, reason (3–500) }. Exige conciliação: editar. ${SCOPE}`,
    response: write,
  },
  batch: {
    tags, security, summary: 'Lote: confirma a sugestão escolhida (pela posição) de várias linhas, cada uma na sua transação',
    description: `Corpo { items: [{ transactionId, suggestionIndex }] } (1–${MAX_BATCH_ITEMS}). Responde 200 { results: [{ transactionId, ok, code? }], okCount, failedCount }: `
      + `o item que falha volta com o código e não desfaz os outros. Exige conciliação: criar. ${SCOPE}`,
    response: { ...write, 200: ok('{ results, okCount, failedCount }') },
  },
  undo: {
    tags, security, params, summary: 'Desfaz a conciliação (estorna o que ela criou; baixa que já existia só é desligada)',
    description: 'Corpo { reason } (5–500; sem ele → 422 RECONCILIATION_UNDO_REASON_REQUIRED). Transferência: desfaz as duas linhas. A linha volta a pendente. '
      + `Exige conciliação: aprovar. ${SCOPE}`,
    response: write,
  },
  listRules: {
    tags, security, summary: 'Regras de conciliação (aprendidas e criadas)',
    description: `Query: active (true|false), direction (receber|pagar). Mais usadas primeiro. Regra de conta fora do escopo não aparece. Exige conciliação: ver.`,
    querystring: query({ active: { type: 'string' }, direction: { type: 'string' } }),
    response: read,
  },
  createRule: {
    tags, security, summary: 'Cria regra de conciliação (idempotente pela chave)',
    description: 'Corpo { idempotencyKey, matchText (normalizado: sem acento, minúsculo, palavras inteiras), direction, categoryId (receita para receber, despesa para pagar), '
      + 'bankAccountId?, amountMinCents?, amountMaxCents?, partyId?, costCenterId?, action? (sugerir|conciliar_automatico; padrão sugerir) }. Mesmo texto ativo na mesma '
      + 'conta e direção → 409. A mesma idempotencyKey com outro corpo → 422 IDEMPOTENCY_KEY_REUSED (o mesmo corpo devolve a regra, 200). '
      + `Exige conciliação: editar. ${SCOPE} ${GLOBAL_RULE}`,
    response: write,
  },
  patchRule: {
    tags, security, params, summary: 'Altera a regra (texto, conta, faixa de valor, pessoa, categoria, centro, ação)',
    description: `Direção não muda (crie outra regra). null limpa conta, faixa, pessoa e centro. Exige conciliação: editar. ${SCOPE} ${GLOBAL_RULE}`,
    response: write,
  },
  deactivateRule: {
    tags, security, params, summary: 'Desativa a regra (repetir não muda nada)',
    description: `Corpo vazio. A regra deixa de sugerir e de conciliar sozinha. Exige conciliação: editar. ${SCOPE} ${GLOBAL_RULE}`,
    response: write,
  },
} as const;
