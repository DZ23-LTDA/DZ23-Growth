import { z } from 'zod';

import { PRICE_TAX_MODES } from '../../../../shared/src/price-tax.js';
import { PUBLIC_BUYER_CODES } from '../../../../shared/src/public-buyer.js';
import { BILLING_FREQUENCIES, MAX_BILLING_DATES } from '../../../../shared/src/recurrence.js';
import { PAYMENT_METHODS, SALES_DISCOUNT_TYPES } from '../../../../shared/src/sales.js';
import { listPageQuerySchema } from '../../core/list-page.js';
import { versionSchema } from '../../database/row-version.js';
import {
  ADJUSTMENT_INDEXES,
  CONTRACT_STATUSES,
  MAX_CONTRACT_ITEMS,
  MAX_GENERATE_DAYS_BEFORE,
} from '../../recurring-contracts/contracts.types.js';
import { MAX_PREVIEW_COUNT } from '../../recurring-contracts/contracts.service.js';

/**
 * F2-D3: validação (zod, estrita) e documentação OpenAPI (esquema Fastify) da API de contratos
 * recorrentes. Como em vendas (C4), a validação de verdade é o zod, no tratador, DEPOIS da decisão
 * de acesso: quem não tem a ação recebe 403 antes de qualquer 400. Os corpos do esquema Fastify
 * são só documentação. Identificadores são texto (até 100): id fora do formato responde 404/422
 * como o inexistente.
 */
const ID = z.string().trim().min(1).max(100);
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Data no formato AAAA-MM-DD.');
const CENTS = z.number().int().min(0).max(99_999_999_999_999);
const REFERENCE = z.string().max(200);
const NOTES = z.string().max(10_000);
const IDEMPOTENCY_KEY = z.string().trim().min(8).max(200);
/** FIX-REV-D: a versão lida, com os 6 dígitos do banco. O `updatedAt` (3 dígitos) é recusado aqui: nunca bateria e a tela ficaria sem saída. */
export const VERSION = versionSchema('do contrato');
const MONTH = z.number().int().min(1).max(12);

const itemSchema = z.object({
  itemId: ID,
  variantId: ID.optional(),
  description: z.string().max(500).optional(),
  quantity: z.string().trim().min(1).max(20),
  unitPriceCents: CENTS.optional(),
  discountCents: CENTS.optional(),
}).strict();

const discountSchema = z.object({
  type: z.enum(SALES_DISCOUNT_TYPES),
  value: z.number().int().min(0).max(99_999_999_999_999),
}).strict();

const endSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('sem_fim') }).strict(),
  z.object({ mode: z.literal('ate_data'), date: DATE }).strict(),
  z.object({ mode: z.literal('n_vezes'), count: z.number().int().min(1).max(MAX_BILLING_DATES) }).strict(),
]);

const adjustmentSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('indice'), index: z.enum(ADJUSTMENT_INDEXES), month: MONTH }).strict(),
  z.object({ mode: z.literal('percentual_fixo'), percentBp: z.number().int().min(0).max(10_000), month: MONTH }).strict(),
]).nullable();

const billingFields = {
  frequency: z.enum(BILLING_FREQUENCIES),
  dayOfMonth: z.number().int().min(1).max(31),
  startDate: DATE,
  end: endSchema,
  paymentMethod: z.enum(PAYMENT_METHODS),
  generateDaysBefore: z.number().int().min(0).max(MAX_GENERATE_DAYS_BEFORE),
};

const ITEMS = z.array(itemSchema).max(MAX_CONTRACT_ITEMS);

export const createContractBodySchema = z.object({
  idempotencyKey: IDEMPOTENCY_KEY,
  partyId: ID,
  salespersonId: ID.optional(),
  items: ITEMS,
  discount: discountSchema.optional(),
  billing: z.object({
    frequency: billingFields.frequency,
    dayOfMonth: billingFields.dayOfMonth.optional(),
    startDate: billingFields.startDate,
    end: billingFields.end.optional(),
    paymentMethod: billingFields.paymentMethod.optional(),
    generateDaysBefore: billingFields.generateDaysBefore.optional(),
  }).strict(),
  adjustment: adjustmentSchema.optional(),
  priceTaxMode: z.enum(PRICE_TAX_MODES).optional(),
  financeCategoryId: REFERENCE.optional(),
  costCenterId: REFERENCE.optional(),
  bankAccountId: REFERENCE.optional(),
  notes: NOTES.optional(),
  terms: z.unknown().optional(),
}).strict();

export const updateContractBodySchema = z.object({
  version: VERSION.optional(),
  partyId: ID.optional(),
  salespersonId: ID.nullable().optional(),
  items: ITEMS.optional(),
  discount: discountSchema.optional(),
  billing: z.object({
    frequency: billingFields.frequency.optional(),
    dayOfMonth: billingFields.dayOfMonth.nullable().optional(),
    startDate: billingFields.startDate.optional(),
    end: billingFields.end.optional(),
    paymentMethod: billingFields.paymentMethod.optional(),
    generateDaysBefore: billingFields.generateDaysBefore.optional(),
  }).strict().optional(),
  adjustment: adjustmentSchema.optional(),
  priceTaxMode: z.enum(PRICE_TAX_MODES).optional(),
  expectedTotalCents: CENTS.optional(),
  financeCategoryId: REFERENCE.nullable().optional(),
  costCenterId: REFERENCE.nullable().optional(),
  bankAccountId: REFERENCE.nullable().optional(),
  notes: NOTES.nullable().optional(),
  terms: z.unknown().optional(),
}).strict();

export const endContractBodySchema = z.object({ date: DATE, version: VERSION.optional() }).strict();
/** Ativar, suspender e retomar: só a versão lida (corpo vazio ou ausente vale). */
export const transitionBodySchema = z.object({ version: VERSION.optional() }).strict();
export const activateBodySchema = z.object({ version: VERSION.optional(), expectedTotalCents: CENTS.optional() }).strict();

export const listContractsQuerySchema = listPageQuerySchema.extend({
  companyId: z.string().optional(),
  status: z.enum(CONTRACT_STATUSES).optional(),
  partyId: ID.optional(),
  q: z.string().trim().max(200).optional(),
}).strict();

export const previewQuerySchema = z.object({
  companyId: z.string().optional(),
  count: z.coerce.number().int().min(1).max(MAX_PREVIEW_COUNT).default(12),
}).strict();

export const companyQuerySchema = z.object({ companyId: z.string().optional() }).strict();
export const contractIdParamsSchema = z.object({ id: z.string().max(100) }).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (só documentação)
 * ---------------------------------------------------------------------------------------------- */

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${description} (HTTP ${status}).`,
    type: 'object',
    additionalProperties: true,
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: {
          code: { type: 'string', enum: [...codes] },
          message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
        },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);

const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'CONTRACT_PATCH_EMPTY', 'CONTRACT_VERSION_REQUIRED'], 'Pedido inválido: campo fora do formato, nada para alterar, ou itens/desconto sem a versão lida (details.fields)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'CONTRACT_DISCOUNT_APPROVAL_REQUIRED'],
  'O perfil de acesso não permite a ação em contratos (ou só nos contratos próprios)');
const E404 = errorEnvelope(404, ['CONTRACT_NOT_FOUND'], 'Contrato não encontrado (ou de outra empresa, ou de outro dono para "só os seus")');
const E409 = errorEnvelope(409, ['CONTRACT_TRANSITION_INVALID', 'CONTRACT_FIELD_LOCKED', 'CONTRACT_ENDED', 'CONTRACT_CHANGED', 'CONTRACT_NUMBER_DUPLICATE', 'CONTRACT_ID_DUPLICATE', 'SEQUENCE_CANNOT_GO_BACK'],
  'Mudança de situação fora da tabela, campo de calendário travado depois de ativar (details.fields), contrato encerrado, ou contrato que mudou desde a versão lida (CONTRACT_CHANGED: details.current traz versão, situação, valor e próxima cobrança atuais)');
const E422 = errorEnvelope(422, ['CONTRACT_INVALID', 'CONTRACT_PARTY_NOT_FOUND', 'CONTRACT_PARTY_NOT_CUSTOMER', 'CONTRACT_SALESPERSON_NOT_FOUND', 'CONTRACT_ITEM_NOT_FOUND',
  'CONTRACT_ITEM_INACTIVE', 'CONTRACT_ITEM_INVALID', 'CONTRACT_TOO_MANY_ITEMS', 'CONTRACT_ITEMS_REQUIRED', 'CONTRACT_DAY_REQUIRED', 'CONTRACT_AMOUNT_INVALID',
  'CONTRACT_END_INVALID', 'CONTRACT_END_BEFORE_START', 'CONTRACT_END_BEFORE_BILLED', 'CONTRACT_END_REACHED', 'CONTRACT_FINANCE_REF_NOT_FOUND', 'FISCAL_RULES_OUTDATED', ...PUBLIC_BUYER_CODES],
  'Cliente órgão público (ou que o cadastro não diz se é) em contrato que cobra da Reforma em diante, pessoa, item ou vendedor inválidos, contrato sem itens ou sem dia de vencimento, valor zero, fim incoerente, ou categoria/centro/conta que não é do Financeiro desta empresa');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A auditoria não gravou; nada foi alterado');

const security = [{ bearerAuth: [] }];
const tags = ['sales'];
const id = { type: 'object', properties: { id: { type: 'string', description: 'UUID do contrato' } } } as const;

const versionDoc = { type: 'string', description: 'A versão que você leu (campo version do contrato). Se o contrato mudou desde então: 409 CONTRACT_CHANGED.' } as const;

const expectedTotalDoc = { type: 'integer', description: 'O total por cobrança, em centavos, que a pessoa conferiu. Com imposto por fora, sem ele ou diferente do calculado: '
  + '409 CONTRACT_TOTAL_CHANGED com { competence, agreedCents, taxesOnTopCents, totalCents, fiscalBlock }.' } as const;

const contractBodyDoc = {
  type: 'object',
  properties: {
    idempotencyKey: { type: 'string', description: '8 a 200 caracteres; repetir a chave devolve o mesmo contrato (só no POST).' },
    partyId: { type: 'string', description: 'Pessoa ativa com papel cliente. Depois de ativado, não muda.' },
    salespersonId: { type: 'string', nullable: true, description: 'Vendedor; no POST, o dono do contrato ("só os seus") passa a ser o usuário dele.' },
    items: { type: 'array', items: { type: 'object', additionalProperties: true, description: '{ itemId, variantId?, description?, quantity ("1", "2.5"), unitPriceCents? (sem: preço do catálogo), discountCents? }' } },
    discount: { type: 'object', additionalProperties: true, description: '{ type: valor | percentual, value: centavos ou pontos-base }' },
    billing: {
      type: 'object',
      additionalProperties: true,
      description: '{ frequency: mensal | bimestral | trimestral | semestral | anual, dayOfMonth (1–31; obrigatório para ativar; 31 cai no último dia do mês curto), startDate, '
        + 'end: { mode: sem_fim } | { mode: ate_data, date } | { mode: n_vezes, count }, paymentMethod, generateDaysBefore (0–60) }. Depois de ativado, frequência, dia, início e fim não mudam.',
    },
    adjustment: { type: 'object', nullable: true, additionalProperties: true, description: '{ mode: indice, index: ipca | igpm | inpc, month } | { mode: percentual_fixo, percentBp, month } | null (sem reajuste). Aplica no mês de aniversário a partir do 2º ano.' },
    priceTaxMode: { type: 'string', description: 'inclui: o preço já tem CBS e IBS. sem: eles somam na cobrança. Sem o campo, o modo da empresa (só no POST). Muda só as cobranças ainda não geradas.' },
    financeCategoryId: { type: 'string', nullable: true },
    costCenterId: { type: 'string', nullable: true },
    bankAccountId: { type: 'string', nullable: true },
    notes: { type: 'string', nullable: true },
    terms: { description: 'Seções e versões do contrato (texto livre em JSON, até 1 MiB).' },
  },
} as const;

export const listContractsRouteSchema = {
  tags, security,
  summary: 'Lista os contratos recorrentes da empresa da sessão',
  description: 'Query: status (rascunho | ativo | suspenso | encerrado), partyId, q (número, pessoa ou observações), page e pageSize (200 por padrão e no máximo). Exige contracts.view; "só os seus" filtra pelo dono.',
  response: { 200: ok('{ items }: resumo de cada contrato (sem itens), do maior número para o menor; meta: page, pageSize e hasMore'), 400: E400, 401: E401, 403: E403 },
} as const;

export const getContractRouteSchema = {
  tags, security,
  summary: 'Lê um contrato com o valor, as cobranças geradas e a próxima cobrança',
  params: id,
  response: { 200: ok('O contrato com amountCents, billings (competência, vencimento, valor, venda) , next ({ dueDate, competence, amountCents, projected } ou null) e, quando a cobrança não é o preço combinado ou a nota não vai sair, '
    + 'nextCharge ({ competence, agreedCents, taxesOnTopCents, totalCents, fiscalBlock }; nulos = ainda não dá para calcular)'), 401: E401, 403: E403, 404: E404 },
} as const;

export const previewContractRouteSchema = {
  tags, security,
  summary: 'Prévia das próximas cobranças (data, competência, valor e reajuste projetado)',
  description: 'Query: count (1 a 60, padrão 12). Reajuste por índice ainda não decidido sai com projected: true e o acumulado dos últimos 12 meses CONHECIDOS (cache do Banco Central), '
    + 'ou percent: null e note "sem índice ainda". Só lê; nunca grava nem chama o Banco Central.',
  params: id,
  response: { 200: ok('{ items: [{ dueDate, competence, amountCents, projected, adjustment? }], nextCharge? }. amountCents é o preço combinado; nextCharge ({ competence, agreedCents, taxesOnTopCents, totalCents, fiscalBlock }) vem '
    + 'quando a primeira cobrança custa outro valor ao cliente (imposto por fora ou ajuste de centavo) ou a nota não vai sair'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422 },
} as const;

export const createContractRouteSchema = {
  tags, security,
  summary: 'Cria um contrato recorrente em rascunho (idempotente por idempotencyKey)',
  description: 'Exige contracts.create. Número da sequência "contrato" da empresa, na mesma transação da gravação e da auditoria.',
  body: contractBodyDoc,
  response: { 201: ok('O contrato criado (rascunho), com amountCents'), 400: E400, 401: E401, 403: E403, 409: E409, 422: E422, 503: E503 },
} as const;

export const updateContractRouteSchema = {
  tags, security,
  summary: 'Altera um contrato (null limpa o campo)',
  description: 'Rascunho: tudo. Ativo ou suspenso: itens, desconto, vendedor, forma de pagamento, antecedência, reajuste, classificação, observações e termos; '
    + 'o novo valor vale da próxima competência ainda não gerada (evento contract.update com effectiveFromCompetence) e nunca muda cobrança já gerada. Encerrado: 409.',
  params: id,
  body: { ...contractBodyDoc, properties: { version: { ...versionDoc, description: `${versionDoc.description} Obrigatória com items, discount ou priceTaxMode.` }, expectedTotalCents: expectedTotalDoc, ...contractBodyDoc.properties } },
  response: { 200: ok('O contrato alterado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

const transitionDoc = (summary: string, description: string, extra: Record<string, unknown> = {}) => ({
  tags, security, summary, description,
  params: id,
  body: { type: 'object', nullable: true, description: 'Opcional: { version } (POST sem corpo vale).', properties: { version: versionDoc, ...extra } },
  response: { 200: ok('O contrato'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const);

export const activateContractRouteSchema = transitionDoc('Ativa o contrato (rascunho → ativo)',
  'Confere pessoa (cliente ativo), itens ativos, vendedor, valor maior que zero, dia de vencimento (422 CONTRACT_DAY_REQUIRED) e que o fim deixa ao menos uma cobrança. Grava a primeira data de cobrança. '
    + 'Preço sem imposto: exige expectedTotalCents igual ao total por cobrança.', { expectedTotalCents: expectedTotalDoc });
export const suspendContractRouteSchema = transitionDoc('Suspende o contrato (ativo → suspenso)', 'Enquanto suspenso, nenhuma cobrança é gerada.');
export const resumeContractRouteSchema = transitionDoc('Retoma o contrato (suspenso → ativo)',
  'Sem cobrar o período suspenso: a próxima cobrança é a primeira da série a partir de hoje (no n_vezes, o período suspenso conta na série). Sem cobrança restante: 422 CONTRACT_END_REACHED.');

export const endContractRouteSchema = {
  tags, security,
  summary: 'Encerra o contrato na data (ativo ou suspenso → encerrado)',
  description: 'Data até hoje: encerrado já. Data futura: o fim vira "até a data" e as cobranças seguem até lá. Data antes do início: 422 CONTRACT_END_BEFORE_START; '
    + 'antes de cobrança já gerada: 422 CONTRACT_END_BEFORE_BILLED.',
  params: id,
  body: { type: 'object', properties: { date: { type: 'string', description: 'AAAA-MM-DD' }, version: versionDoc } },
  response: { 200: ok('O contrato'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;
