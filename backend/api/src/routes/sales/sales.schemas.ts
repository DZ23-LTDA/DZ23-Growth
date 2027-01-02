import { z } from 'zod';

import { PUBLIC_BUYER_CODES } from '../../../../shared/src/public-buyer.js';
import { versionSchema } from '../../database/row-version.js';
import {
  PAYMENT_METHODS,
  SALES_DISCOUNT_TYPES,
  SALES_DOCUMENT_KINDS,
  SALES_LIMITS,
  SALES_STATUSES,
} from '../../../../shared/src/sales.js';

/**
 * F2-C4: validação (zod, estrita) e documentação OpenAPI (esquema Fastify) da API de vendas.
 *
 * A validação de verdade é o zod, no tratador, DEPOIS da decisão de acesso: quem não tem a ação
 * recebe 403 antes de qualquer 400. Os corpos do esquema Fastify são só documentação (sem
 * `required`, limites nem `additionalProperties: false`), como nas rotas de pessoas (B3).
 * Identificadores são texto (até 100): id fora do formato responde 404/422 como o inexistente.
 */
const ID = z.string().trim().min(1).max(100);
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Data no formato AAAA-MM-DD.');
const CENTS = z.number().int().min(0).max(99_999_999_999_999);
const REFERENCE = z.string().max(SALES_LIMITS.maxReferenceLength);
const NOTES = z.string().max(SALES_LIMITS.maxNotesLength);
const IDEMPOTENCY_KEY = z.string().trim().min(8).max(200);
/** FIX-REV-E: a versão lida do documento. */
const VERSION = versionSchema('do documento');
const ALL_STATUSES = [...new Set(Object.values(SALES_STATUSES).flat())] as [string, ...string[]];

const itemSchema = z.object({
  itemId: ID,
  variantId: ID.optional(),
  description: z.string().max(SALES_LIMITS.maxDescriptionLength).optional(),
  quantity: z.string().trim().min(1).max(20),
  unitPriceCents: CENTS.optional(),
  discountCents: CENTS.optional(),
}).strict();

const installmentSchema = z.object({
  number: z.number().int().min(1).max(SALES_LIMITS.maxInstallments),
  dueDate: DATE,
  amountCents: CENTS,
  method: z.enum(PAYMENT_METHODS),
}).strict();

const discountSchema = z.object({
  type: z.enum(SALES_DISCOUNT_TYPES),
  value: z.number().int().min(0).max(99_999_999_999_999),
}).strict();

const ITEMS = z.array(itemSchema).min(1).max(SALES_LIMITS.maxItems);
const INSTALLMENTS = z.array(installmentSchema).max(SALES_LIMITS.maxInstallments);

const documentFields = {
  partyId: ID,
  salespersonId: ID.optional(),
  priceListId: ID.optional(),
  issueDate: DATE.optional(),
  validUntil: DATE.optional(),
  deliveryDate: DATE.optional(),
  financeCategoryId: REFERENCE.optional(),
  costCenterId: REFERENCE.optional(),
  bankAccountId: REFERENCE.optional(),
  items: ITEMS,
  discount: discountSchema.optional(),
  freightCents: CENTS.optional(),
  otherCostsCents: CENTS.optional(),
  installments: INSTALLMENTS.optional(),
  notes: NOTES.optional(),
  internalNotes: NOTES.optional(),
  fiscalNotes: NOTES.optional(),
  fiscalOperationNature: REFERENCE.optional(),
  // F4-H1: regra de operação da C2 (natureza de operação) para a nota.
  fiscalOperationRuleId: ID.optional(),
  opportunityId: ID.optional(),
  contractId: ID.optional(),
  overrideCreditLimit: z.boolean().optional(),
  // R27: o total que a pessoa conferiu na tela e, com a nota travada, o motivo que ela leu.
  expectedTotalCents: CENTS.optional(),
  acknowledgeFiscalBlock: z.object({ readinessHash: z.string().regex(/^[0-9a-f]{64}$/u) }).strict().optional(),
} as const;

export const createSalesDocumentBodySchema = z.object({
  kind: z.enum(SALES_DOCUMENT_KINDS),
  idempotencyKey: IDEMPOTENCY_KEY,
  ...documentFields,
}).strict();

export const updateSalesDocumentBodySchema = z.object({
  partyId: ID.optional(),
  salespersonId: ID.nullable().optional(),
  priceListId: ID.nullable().optional(),
  issueDate: DATE.optional(),
  validUntil: DATE.nullable().optional(),
  deliveryDate: DATE.nullable().optional(),
  financeCategoryId: REFERENCE.nullable().optional(),
  costCenterId: REFERENCE.nullable().optional(),
  bankAccountId: REFERENCE.nullable().optional(),
  items: ITEMS.optional(),
  discount: discountSchema.nullable().optional(),
  freightCents: CENTS.optional(),
  otherCostsCents: CENTS.optional(),
  installments: INSTALLMENTS.optional(),
  notes: NOTES.nullable().optional(),
  internalNotes: NOTES.nullable().optional(),
  fiscalNotes: NOTES.nullable().optional(),
  fiscalOperationNature: REFERENCE.nullable().optional(),
  // F4-H1: na venda confirmada também muda, enquanto não há nota viva (409 SALE_LOCKED_BY_FISCAL_DOCUMENT).
  fiscalOperationRuleId: ID.nullable().optional(),
  opportunityId: ID.nullable().optional(),
  contractId: ID.nullable().optional(),
  // F3-H3: novo dono da venda confirmada (usuário de vendedor ativo; exige sales.approve).
  ownerId: z.string().trim().min(1).max(200).optional(),
  // R27: o total que a pessoa conferiu na tela.
  expectedTotalCents: CENTS.optional(),
  version: VERSION.optional(),
}).strict();

export const convertSalesDocumentBodySchema = z.object({
  to: z.enum(['venda', 'pedido']),
  idempotencyKey: IDEMPOTENCY_KEY,
  issueDate: DATE.optional(),
  installments: INSTALLMENTS.optional(),
  overrideCreditLimit: z.boolean().optional(),
  // R27: o total que a pessoa conferiu na tela e, com a nota travada, o motivo que ela leu.
  expectedTotalCents: CENTS.optional(),
  acknowledgeFiscalBlock: z.object({ readinessHash: z.string().regex(/^[0-9a-f]{64}$/u) }).strict().optional(),
  version: VERSION.optional(),
}).strict();

export const invoiceSalesOrderBodySchema = convertSalesDocumentBodySchema.omit({ to: true });

export const quoteStatusBodySchema = z.object({
  status: z.enum(['enviado', 'aprovado', 'recusado']),
  reason: z.string().max(1000).optional(),
  version: VERSION.optional(),
}).strict();

export const cancelSalesDocumentBodySchema = z.object({
  reason: z.string().trim().min(1).max(1000),
}).strict();

export const duplicateSalesDocumentBodySchema = z.object({
  idempotencyKey: IDEMPOTENCY_KEY.optional(),
}).strict();

export const listSalesDocumentsQuerySchema = z.object({
  companyId: z.string().optional(),
  kind: z.enum(SALES_DOCUMENT_KINDS).optional(),
  /** Um ou mais estados separados por vírgula. Vazio (`?status=`, só vírgulas): sem filtro (F2-FIX6). */
  status: z.string().max(200).optional()
    .transform((value) => {
      if (value === undefined) return undefined;
      const parts = value.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
      return parts.length > 0 ? parts : undefined;
    })
    .refine((values) => values === undefined || values.every((value) => ALL_STATUSES.includes(value)), 'Estado desconhecido.'),
  partyId: ID.optional(),
  salespersonId: ID.optional(),
  from: DATE.optional(),
  to: DATE.optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

export const companyQuerySchema = z.object({ companyId: z.string().optional() }).strict();
export const salesDocumentIdParamsSchema = z.object({ id: z.string().max(100) }).strict();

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

/**
 * FIX-O10A (M-02): `items[].costCents` (custo cadastrado do catálogo copiado na venda) só sai para quem vê o custo do catálogo
 * (dono, R-F5-08 — a leitura do financeiro só sem "só os seus", R-F5-20 — ou products.edit); para os outros o servidor omite a chave.
 */
export const SALES_ITEM_COST_NOTE = 'Custo do item (items[].costCents) só para quem vê custo (dono, estoque: editar, compras: ver, leitura do financeiro sem "só os seus" ou produtos: editar); para os outros a chave não vem.';
const ok = (description: string) => ({ description: `${description}. ${SALES_ITEM_COST_NOTE}`, type: 'object', additionalProperties: true } as const);

const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'SALES_INVALID', 'SALES_PATCH_EMPTY', 'SALES_VERSION_REQUIRED'], 'Pedido inválido: campo fora do formato, nada para alterar ou valor mudado sem a versão lida (details.fields)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'SALES_DISCOUNT_APPROVAL_REQUIRED',
  'SALE_OWNER_CHANGE_FORBIDDEN'],
  'O perfil de acesso não permite a ação em vendas (ou só nos documentos próprios), o desconto passa da alçada sem sales.approve, ou a troca do dono da venda confirmada sem sales.approve');
const E404 = errorEnvelope(404, ['SALES_DOCUMENT_NOT_FOUND'], 'Documento não encontrado (ou de outra empresa, ou de outro vendedor para "só os seus")');
const E409 = errorEnvelope(409, ['SALE_LOCKED', 'SALES_INVALID_TRANSITION', 'CREDIT_LIMIT_EXCEEDED', 'SALE_HAS_PAYMENTS', 'SALES_IDEMPOTENCY_KEY_REUSED',
  'SALES_NUMBER_DUPLICATE', 'SALES_SOURCE_ALREADY_CONVERTED', 'SALES_ID_DUPLICATE', 'SALES_DOCUMENT_CHANGED',
  'SALES_TOTAL_CHANGED', 'SALES_FISCAL_NOT_READY', 'PRICE_COMPOSITION_STALE'],
  'Total diferente do combinado (imposto por fora ou ajuste de centavo) ainda não conferido (details.agreedCents/taxesOnTopCents/totalCents: repita com expectedTotalCents), nota que não vai sair (details.readinessHash/reasons: repita com acknowledgeFiscalBlock), documento travado, mudança de situação fora da tabela, limite de crédito (details.openCents/limitCents/reason), venda com parcela recebida ou documento que mudou desde a versão lida (details.changedBy e details.current)');
const E422 = errorEnvelope(422, ['SALES_FINANCE_REF_UNKNOWN', 'SALES_PARTY_NOT_CUSTOMER', 'SALES_PARTY_NOT_FOUND', 'SALES_ITEM_INACTIVE', 'SALES_ITEM_NOT_FOUND', 'SALES_SALESPERSON_NOT_FOUND',
  'SALES_PRICE_LIST_NOT_FOUND', 'SALES_INSTALLMENTS_MISMATCH', 'SALES_INSTALLMENTS_INVALID', 'SALES_DATE_INVALID', 'SALES_ITEMS_REQUIRED', 'SALES_QUANTITY_INVALID',
  'SALES_AMOUNT_INVALID', 'SALES_LINE_NEGATIVE', 'SALES_DISCOUNT_INVALID', 'SALES_TOO_MANY_ITEMS', 'IDEMPOTENCY_KEY_REUSED', 'SALE_OWNER_CHANGE_NOT_ALLOWED', 'SALES_TAX_UNKNOWN', 'FISCAL_RULES_OUTDATED', ...PUBLIC_BUYER_CODES],
  'Cliente órgão público (ou que parece ser) em venda da Reforma em diante, preço sem imposto sem como calcular o que soma por fora (details.reasons), cliente, item, vendedor (ou novo dono que não é vendedor ativo) ou tabela inválidos, valores e parcelas que não fecham, a mesma idempotencyKey com outro corpo, ou ownerId em orçamento/pedido');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A auditoria não gravou; nada foi alterado');

const security = [{ bearerAuth: [] }];
const tags = ['sales'];
const id = { type: 'object', properties: { id: { type: 'string', description: 'UUID do documento' } } } as const;
const installments = { type: 'array', items: { type: 'object', additionalProperties: true, description: '{ number, dueDate, amountCents, method }' } } as const;

const versionDoc = { type: 'string', description: 'A versão que você leu (campo version do documento). Se ele mudou desde então: 409 SALES_DOCUMENT_CHANGED e nada é gravado.' } as const;

const expectedTotalCents = { type: 'integer', description: 'O total que você conferiu, em centavos. Obrigatório quando há imposto por fora na venda, quando a nota de serviço não fecha no preço combinado (até 3 centavos a menos por item) ou quando o total mudou desde a origem; diferente do calculado: 409 SALES_TOTAL_CHANGED e nada é gravado.' } as const;
const acknowledgeFiscalBlock = { type: 'object', properties: { readinessHash: { type: 'string' } }, description: 'Confirma ciente de que a nota não vai sair: o readinessHash do 409 SALES_FISCAL_NOT_READY. Fica na trilha.' } as const;

const documentBodyDoc = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: [...SALES_DOCUMENT_KINDS], description: 'orcamento nasce rascunho; pedido nasce aberto; venda nasce CONFIRMADA (contas a receber e comissão na mesma transação). Só no POST.' },
    idempotencyKey: { type: 'string', description: '8 a 200 caracteres; repetir a chave devolve o mesmo documento (só no POST).' },
    partyId: { type: 'string', description: 'Pessoa ativa com papel cliente.' },
    salespersonId: { type: 'string', nullable: true, description: 'Vendedor; o dono do documento ("só os seus") passa a ser o usuário dele.' },
    ownerId: { type: 'string', description: 'Só no PATCH de venda confirmada, com sales.approve: novo dono ("só os seus"), usuário de um vendedor ativo; os títulos em aberto da venda vão junto (trilha sales.owner_transfer). Orçamento e pedido: 422 (o dono segue o vendedor).' },
    priceListId: { type: 'string', nullable: true },
    issueDate: { type: 'string', description: 'AAAA-MM-DD (padrão: hoje).' },
    validUntil: { type: 'string', nullable: true, description: 'Orçamento: padrão hoje + validade das configurações.' },
    deliveryDate: { type: 'string', nullable: true },
    financeCategoryId: { type: 'string', nullable: true },
    costCenterId: { type: 'string', nullable: true },
    bankAccountId: { type: 'string', nullable: true },
    items: { type: 'array', items: { type: 'object', additionalProperties: true, description: '{ itemId, variantId?, description?, quantity ("2", "0.5"), unitPriceCents? (sem: preço da tabela/variação/item), discountCents? }' } },
    discount: { type: 'object', nullable: true, additionalProperties: true, description: '{ type: valor | percentual, value: centavos ou pontos-base }' },
    freightCents: { type: 'integer' },
    otherCostsCents: { type: 'integer' },
    installments,
    notes: { type: 'string', nullable: true },
    internalNotes: { type: 'string', nullable: true },
    fiscalNotes: { type: 'string', nullable: true },
    fiscalOperationNature: { type: 'string', nullable: true },
    fiscalOperationRuleId: { type: 'string', format: 'uuid', nullable: true, description: 'F4-H1: regra de operação (natureza de operação) da nota.' },
    opportunityId: { type: 'string', nullable: true },
    contractId: { type: 'string', nullable: true },
    overrideCreditLimit: { type: 'boolean', description: 'Confirmar acima do limite de crédito; exige sales.approve (auditado). Só no POST.' },
    expectedTotalCents,
    acknowledgeFiscalBlock,
  },
} as const;

export const listSalesDocumentsRouteSchema = {
  tags, security,
  summary: 'Lista orçamentos, pedidos e vendas da empresa da sessão',
  description: 'Query: kind, status (um ou mais, separados por vírgula), partyId, salespersonId, from e to (emissão AAAA-MM-DD), q (número exato ou texto), page, pageSize (até 200). '
    + 'Exige sales.view; "só os seus" filtra a lista E o total pelo dono do documento.',
  response: { 200: ok('{ items, total, page, pageSize }'), 400: E400, 401: E401, 403: E403 },
} as const;

export const getSalesDocumentRouteSchema = {
  tags, security,
  summary: 'Lê um documento de venda (com linhas, parcelas e, na venda, a situação das contas a receber)',
  params: id,
  response: { 200: ok('O documento com `receivables`'), 401: E401, 403: E403, 404: E404 },
} as const;

export const createSalesDocumentRouteSchema = {
  tags, security,
  summary: 'Cria orçamento, pedido ou venda (idempotente por idempotencyKey)',
  description: 'Exige sales.create. Venda nasce confirmada: número, contas a receber, comissão e auditoria na MESMA transação. '
    + 'Desconto total acima do limite das configurações exige sales.approve (403 SALES_DISCOUNT_APPROVAL_REQUIRED). '
    + 'Venda acima do limite de crédito: 409 CREDIT_LIMIT_EXCEEDED, salvo overrideCreditLimit com sales.approve.',
  body: documentBodyDoc,
  response: { 201: ok('O documento criado'), 400: E400, 401: E401, 403: E403, 409: E409, 422: E422, 503: E503 },
} as const;

export const updateSalesDocumentRouteSchema = {
  tags, security,
  summary: 'Altera um documento (null limpa o campo); venda confirmada só muda observações',
  description: 'Em orçamento e pedido abertos, items, discount, freightCents, otherCostsCents e installments exigem version (400 SALES_VERSION_REQUIRED). '
    + 'Orçamento aprovado cujos itens, valores, parcelas ou cliente mudam volta para enviado (aguardando a aprovação), o link do cliente para de valer e a trilha grava sales.quote.reopen.',
  params: id,
  body: { ...documentBodyDoc, properties: { version: versionDoc, ...documentBodyDoc.properties } },
  response: { 200: ok('O documento alterado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

export const convertSalesDocumentRouteSchema = {
  tags, security,
  summary: 'Converte o orçamento em venda (ou pedido) em 1 clique',
  description: 'Aceita orçamento rascunho, enviado ou aprovado (aprova implícito, com evento). Converter de novo — com a mesma chave ou outra — devolve o MESMO documento.',
  params: id,
  body: { type: 'object', properties: { to: { type: 'string', enum: ['venda', 'pedido'] }, idempotencyKey: { type: 'string' }, issueDate: { type: 'string' }, installments, overrideCreditLimit: { type: 'boolean' }, expectedTotalCents, acknowledgeFiscalBlock, version: versionDoc } },
  response: { 200: ok('A venda (ou o pedido) gerada'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

export const invoiceSalesOrderRouteSchema = {
  tags, security,
  summary: 'Fatura o pedido (vira venda confirmada); faturar de novo devolve a mesma venda',
  params: id,
  body: { type: 'object', properties: { idempotencyKey: { type: 'string' }, issueDate: { type: 'string' }, installments, overrideCreditLimit: { type: 'boolean' }, expectedTotalCents, acknowledgeFiscalBlock, version: versionDoc } },
  response: { 200: ok('A venda gerada'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

export const quoteStatusRouteSchema = {
  tags, security,
  summary: 'Muda a situação do orçamento (enviado, aprovado ou recusado)',
  params: id,
  body: { type: 'object', properties: { status: { type: 'string', enum: ['enviado', 'aprovado', 'recusado'] }, reason: { type: 'string' }, version: versionDoc } },
  response: { 200: ok('O orçamento'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const cancelSalesDocumentRouteSchema = {
  tags, security,
  summary: 'Cancela venda (contas em aberto canceladas, comissões estornadas) ou pedido',
  description: 'Venda com parcela recebida: 409 SALE_HAS_PAYMENTS e nada muda. Orçamento não se cancela (é recusado).',
  params: id,
  body: { type: 'object', properties: { reason: { type: 'string' } } },
  response: { 200: ok('O documento cancelado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const duplicateSalesDocumentRouteSchema = {
  tags, security,
  summary: 'Duplica como novo rascunho (venda vira orçamento, nunca nova cobrança)',
  params: id,
  body: { type: 'object', nullable: true, description: 'Opcional (POST sem corpo vale).', properties: { idempotencyKey: { type: 'string' } } },
  response: { 201: ok('O documento novo'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;
