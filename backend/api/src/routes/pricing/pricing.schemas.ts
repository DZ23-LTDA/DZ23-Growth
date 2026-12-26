import { z } from 'zod';

import {
  COMMISSION_BASES,
  COMMISSION_RULE_SCOPES,
  MAX_PRICE_LIST_ITEMS,
  PRICE_LIST_APPLIES_TO,
  PRICE_LIST_KINDS,
  MAX_ADJUSTMENT_BP,
  MAX_COMMISSION_BP,
  MIN_ADJUSTMENT_BP_EXCLUSIVE,
} from '../../pricing/pricing.types.js';
import { versionSchema } from '../../database/row-version.js';
import { MAX_MONEY_CENTS } from '../../../../shared/src/money.js';
import { COMMISSION_TAX_BASES, PRICE_TAX_MODES } from '../../../../shared/src/price-tax.js';
import { SALES_LIMITS } from '../../../../shared/src/sales.js';

/**
 * F2-C3: validação (zod, estrita: campo desconhecido → 400) e documentação OpenAPI (esquema Fastify)
 * da API de preços, vendedores, regras de comissão e configurações de venda.
 *
 * A validação de verdade é o zod, no tratador, DEPOIS da decisão de acesso: quem não tem a ação
 * recebe 403 antes de qualquer 400. Os corpos do esquema Fastify são só documentação (sem
 * `required`, limites nem `additionalProperties: false`). As regras de negócio (nome, ajuste só na
 * tabela percentual, alvo da regra, validade) ficam no domínio (C1) e voltam como 422.
 */
const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const INT = z.number().int();
/*
 * F2-FIX6 (item 7): dinheiro e percentual com limite inferior E superior já no zod (400), iguais aos do
 * domínio (C1/C4), que continua conferindo (422) para quem chama o serviço sem passar pela rota.
 */
const PRICE_CENTS = INT.min(0).max(MAX_MONEY_CENTS);
const ADJUSTMENT_BP = INT.min(MIN_ADJUSTMENT_BP_EXCLUSIVE + 1).max(MAX_ADJUSTMENT_BP);
const COMMISSION_BP = INT.min(0).max(MAX_COMMISSION_BP);
const DISCOUNT_BP = INT.min(0).max(10_000);
const idempotencyKey = z.string().trim().min(8).max(200);

export const idParamsSchema = z.object({ id: UUID });
export const activeQuerySchema = z.object({ active: z.enum(['true', 'false']).transform((value) => value === 'true').optional() }).strict();

const priceListItem = z.object({ itemId: UUID, variantId: UUID.optional(), priceCents: PRICE_CENTS }).strict();
/** Mais que o limite chega ao domínio para virar 422 PRICE_LIST_TOO_MANY_ITEMS com a próxima ação. */
const priceListItems = z.array(priceListItem).max(MAX_PRICE_LIST_ITEMS + 1);

export const createPriceListBodySchema = z.object({
  idempotencyKey,
  name: z.string().max(500),
  kind: z.enum(PRICE_LIST_KINDS),
  adjustmentBp: ADJUSTMENT_BP.optional(),
  appliesTo: z.enum(PRICE_LIST_APPLIES_TO).default('todos'),
  validFrom: DATE.optional(),
  validTo: DATE.optional(),
  active: z.boolean().default(true),
  items: priceListItems.optional(),
}).strict();

/** FIX-REV-E: a versão lida da tabela. */
const VERSION = versionSchema('da tabela');

export const updatePriceListBodySchema = z.object({
  name: z.string().max(500).optional(),
  kind: z.enum(PRICE_LIST_KINDS).optional(),
  adjustmentBp: ADJUSTMENT_BP.nullable().optional(),
  appliesTo: z.enum(PRICE_LIST_APPLIES_TO).optional(),
  validFrom: DATE.nullable().optional(),
  validTo: DATE.nullable().optional(),
  active: z.boolean().optional(),
  version: VERSION.optional(),
}).strict();

/** `version` obrigatória, mas quem diz (400 PRICE_LIST_VERSION_REQUIRED, com o que fazer) é o serviço. */
export const replacePriceListItemsBodySchema = z.object({ items: priceListItems, version: VERSION.optional() }).strict();

const salespersonFields = {
  name: z.string().max(500),
  userId: z.string().trim().min(1).max(200),
  email: z.string().max(254),
  defaultCommissionBp: COMMISSION_BP,
  active: z.boolean(),
};

export const createSalespersonBodySchema = z.object({
  idempotencyKey,
  name: salespersonFields.name,
  userId: salespersonFields.userId.optional(),
  email: salespersonFields.email.optional(),
  defaultCommissionBp: salespersonFields.defaultCommissionBp.optional(),
  active: salespersonFields.active.default(true),
}).strict();

export const updateSalespersonBodySchema = z.object({
  name: salespersonFields.name.optional(),
  userId: salespersonFields.userId.nullable().optional(),
  email: salespersonFields.email.nullable().optional(),
  defaultCommissionBp: salespersonFields.defaultCommissionBp.nullable().optional(),
  active: salespersonFields.active.optional(),
}).strict();

export const createCommissionRuleBodySchema = z.object({
  idempotencyKey,
  salespersonId: UUID.nullable().default(null),
  scope: z.enum(COMMISSION_RULE_SCOPES),
  categoryId: UUID.optional(),
  itemId: UUID.optional(),
  percentBp: COMMISSION_BP,
  base: z.enum(COMMISSION_BASES).default('faturamento'),
  validFrom: DATE.optional(),
  validTo: DATE.optional(),
  active: z.boolean().default(true),
}).strict();

export const updateCommissionRuleBodySchema = z.object({
  salespersonId: UUID.nullable().optional(),
  scope: z.enum(COMMISSION_RULE_SCOPES).optional(),
  categoryId: UUID.nullable().optional(),
  itemId: UUID.nullable().optional(),
  percentBp: COMMISSION_BP.optional(),
  base: z.enum(COMMISSION_BASES).optional(),
  validFrom: DATE.nullable().optional(),
  validTo: DATE.nullable().optional(),
  active: z.boolean().optional(),
}).strict();

export const unitPriceQuerySchema = z.object({
  itemId: UUID,
  variantId: UUID.optional(),
  partyId: UUID.optional(),
  priceListId: UUID.optional(),
  on: DATE.optional(),
}).strict();

const sequenceNumber = INT.min(1).max(Number.MAX_SAFE_INTEGER);
export const salesSettingsBodySchema = z.object({
  maxDiscountBp: DISCOUNT_BP.optional(),
  defaultValidityDays: INT.min(1).max(SALES_LIMITS.maxValidityDays).optional(),
  defaultInstallments: INT.min(1).max(SALES_LIMITS.maxInstallments).optional(),
  defaultIntervalDays: INT.min(0).max(SALES_LIMITS.maxIntervalDays).optional(),
  quoteFooter: z.string().max(10_000).nullable().optional(),
  priceTaxMode: z.enum(PRICE_TAX_MODES).optional(),
  commissionTaxBase: z.enum(COMMISSION_TAX_BASES).optional(),
  nextNumbers: z.object({
    orcamento: sequenceNumber.optional(),
    pedido: sequenceNumber.optional(),
    venda: sequenceNumber.optional(),
    contrato: sequenceNumber.optional(),
  }).strict().optional(),
}).strict();

/* ------------------------------------------------------------------------------------------------
 * Documentação OpenAPI
 * ---------------------------------------------------------------------------------------------- */

function errorEnvelope(_status: number, codes: readonly string[], description: string) {
  return {
    description,
    type: 'object',
    required: ['success', 'error'],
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
const ACCESS_CODES = ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'] as const;
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'PRICING_PATCH_EMPTY', 'PRICE_LIST_VERSION_REQUIRED'], 'Pedido inválido (campo fora do formato, campo desconhecido, nada para alterar ou preço de tabela sem a versão lida)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ACCESS_CODES, 'O perfil de acesso não permite a ação');
const E404 = errorEnvelope(404, ['PRICE_LIST_NOT_FOUND', 'SALESPERSON_NOT_FOUND', 'COMMISSION_RULE_NOT_FOUND'], 'Registro não encontrado nesta empresa');
const E409 = errorEnvelope(409, ['PRICE_LIST_NAME_DUPLICATE', 'PRICE_LIST_ITEM_DUPLICATE', 'PRICE_LIST_CHANGED', 'SALESPERSON_USER_DUPLICATE', 'PRICING_ID_DUPLICATE', 'PRICING_IDEMPOTENCY_KEY_REUSED', 'SEQUENCE_CANNOT_GO_BACK'], 'Conflito com o que já está gravado');
const E422 = errorEnvelope(422, [
  'PRICE_LIST_INVALID', 'PRICE_LIST_TOO_MANY_ITEMS', 'PRICING_DATE_INVALID', 'PRICING_VALIDITY_INVALID', 'PRICING_ID_INVALID',
  'PRICING_ITEM_NOT_FOUND', 'PRICING_VARIANT_NOT_FOUND', 'PRICING_CATEGORY_NOT_FOUND', 'PRICING_PARTY_NOT_FOUND', 'PRICE_LIST_NOT_FOUND',
  'SALESPERSON_INVALID', 'SALESPERSON_USER_NOT_MEMBER', 'COMMISSION_RULE_INVALID', 'COMMISSION_RULE_SALESPERSON_NOT_FOUND',
  'SALES_SETTINGS_INVALID', 'SEQUENCE_INVALID_VALUE',
], 'Regra de negócio ou referência inexistente nesta empresa (item, variação do item, categoria, cliente, vendedor ou membro)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');

const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };
const write = { 200: ok('Registro gravado'), 201: ok('Registro criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Pricing'];
const idParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const LIST_ACCESS = 'Exige vendas: ver OU produtos: ver.';
const LIST_WRITE = 'Exige configurações: editar.';
const RULE_READ = 'Exige comissões: ver; com "só os seus", só as regras do vendedor ligado ao usuário e as de todos.';
const RULE_WRITE = 'Exige comissões: aprovar.';

export const pricingRouteSchemas = {
  listPriceLists: { tags, security, summary: 'Lista tabelas de preço', description: `Query: active (true|false). ${LIST_ACCESS}`, response: read },
  getPriceList: { tags, security, summary: 'Tabela de preço com os itens', params: idParam, description: LIST_ACCESS, response: read },
  createPriceList: {
    tags, security, summary: 'Cria tabela de preço (idempotente)',
    description: 'Corpo { idempotencyKey, name, kind: percentual | fixa, adjustmentBp (só percentual; inteiro de −9 999 a 100 000; −1000 = −10 %), appliesTo: produtos | servicos | todos, validFrom?, validTo?, active?, items?: [{ itemId, variantId?, priceCents (0 a 99 999 999 999 999) }] }. '
      + `Item e variação precisam existir no catálogo da empresa (a variação, DO item) → senão 422. ${LIST_WRITE}`,
    response: write,
  },
  updatePriceList: { tags, security, summary: 'Altera tabela de preço (null limpa)', params: idParam, description: `adjustmentBp exige version (campo version da tabela lida); se a tabela mudou desde então: 409 PRICE_LIST_CHANGED (details.changedBy e details.current). ${LIST_WRITE}`, response: write },
  replacePriceListItems: {
    tags, security, summary: 'Troca os itens da tabela de preço em lote (até 5 000)', params: idParam,
    description: `Corpo { version, items: [{ itemId, variantId?, priceCents (0 a 99 999 999 999 999) }] }. Troca o conjunto inteiro: version (da tabela lida) é obrigatória — sem ela 400 PRICE_LIST_VERSION_REQUIRED; se a tabela mudou desde então, 409 PRICE_LIST_CHANGED e nada é gravado. Referência inexistente → 422 com o item. ${LIST_WRITE}`,
    response: write,
  },
  deletePriceList: { tags, security, summary: 'Exclui tabela de preço (exclusão lógica)', params: idParam, description: LIST_WRITE, response: write },

  listSalespeople: { tags, security, summary: 'Lista vendedores', description: `Query: active. ${LIST_ACCESS}`, response: read },
  getSalesperson: { tags, security, summary: 'Vendedor', params: idParam, description: LIST_ACCESS, response: read },
  createSalesperson: {
    tags, security, summary: 'Cadastra vendedor (idempotente)',
    description: `Corpo { idempotencyKey, name, userId? (membro ATIVO da empresa → senão 422 SALESPERSON_USER_NOT_MEMBER), email?, defaultCommissionBp? (0 a 10 000 = 0 a 100 %), active? }. ${LIST_WRITE}`,
    response: write,
  },
  updateSalesperson: { tags, security, summary: 'Altera vendedor (null limpa)', params: idParam, description: LIST_WRITE, response: write },
  deleteSalesperson: { tags, security, summary: 'Exclui vendedor (exclusão lógica)', params: idParam, description: LIST_WRITE, response: write },

  listCommissionRules: { tags, security, summary: 'Lista regras de comissão', description: `Query: active. ${RULE_READ}`, response: read },
  getCommissionRule: { tags, security, summary: 'Regra de comissão', params: idParam, description: RULE_READ, response: read },
  createCommissionRule: {
    tags, security, summary: 'Cria regra de comissão (idempotente)',
    description: `Corpo { idempotencyKey, salespersonId (null = todos), scope: geral | categoria | item, categoryId?, itemId?, percentBp (0 a 10 000 = 0 a 100 %), base: faturamento | recebimento, validFrom?, validTo?, active? }. Item e categoria precisam existir no catálogo da empresa → senão 422. ${RULE_WRITE}`,
    response: write,
  },
  updateCommissionRule: { tags, security, summary: 'Altera regra de comissão (null limpa)', params: idParam, description: RULE_WRITE, response: write },
  deleteCommissionRule: { tags, security, summary: 'Exclui regra de comissão (exclusão lógica)', params: idParam, description: RULE_WRITE, response: write },

  unitPrice: {
    tags, security, summary: 'Preço unitário do item (tabela do cliente, variação, item)',
    description: `Query: itemId, variantId?, partyId? (usa a tabela padrão do cliente), priceListId? (tabela escolhida; vence a do cliente), on? (AAAA-MM-DD, padrão hoje). Resposta { unitPriceCents, source: lista_item | lista_percentual | variacao | item, priceListId }. ${LIST_ACCESS}`,
    response: { ...read, 422: E422 },
  },
  getSalesSettings: {
    tags, security, summary: 'Configurações de venda e próximos números',
    description: 'Resposta { maxDiscountBp, defaultValidityDays, defaultInstallments, defaultIntervalDays, quoteFooter?, priceTaxMode, commissionTaxBase, nextNumbers: { orcamento, pedido, venda, contrato } }. Exige configurações: editar.',
    response: read,
  },
  getPriceTaxGuide: {
    tags, security, summary: 'O preço cadastrado já tem CBS e IBS? O que muda com cada resposta',
    description: 'Resposta { applies, onTop: { available, reason }, example: { priceCents, icmsPercent, includedTaxesCents, includedNetCents, onTopPayableCents } | null, unchanged: { openQuotes, contracts, priceLists } }, em centavos. applies = false: nada muda para o regime da empresa. Só leitura; a escolha é gravada em PUT /api/sales/settings (priceTaxMode). Exige configurações: editar.',
    response: read,
  },
  getSalesRules: {
    tags, security, summary: 'Regras de venda que o formulário e o PDF do orçamento usam',
    description: 'Resposta { rules: { maxDiscountBp, defaultValidityDays, quoteFooter?, priceTaxMode? } }; priceTaxMode só vem ("sem") quando o preço é cadastrado sem CBS e IBS. Não traz a numeração nem as outras configurações. Exige vendas: ver.',
    response: read,
  },
  updateSalesSettings: {
    tags, security, summary: 'Altera configurações de venda e a numeração (só para frente)',
    description: 'Corpo { maxDiscountBp? (0 a 10 000), defaultValidityDays? (1 a 3 650), defaultInstallments? (1 a 120), defaultIntervalDays? (0 a 365), quoteFooter? (null limpa), priceTaxMode? (inclui = o preço cadastrado já tem CBS e IBS; sem = eles somam na cobrança), commissionTaxBase? (combinado | sem_cbs_ibs), nextNumbers?: { orcamento?, pedido?, venda?, contrato? } }. Número menor que o próximo → 409 SEQUENCE_CANNOT_GO_BACK. priceTaxMode sem, enquanto não estiver liberado para o regime da empresa → 409 SALES_PRICE_MODE_LOCKED com o motivo; venda, orçamento e contrato que já existem não mudam. Exige configurações: editar.',
    response: write,
  },
} as const;
