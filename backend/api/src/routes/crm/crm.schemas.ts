import { z } from 'zod';

import { SALES_LIMITS } from '../../../../shared/src/sales.js';
import { CRM_LIMITS, CRM_OPPORTUNITY_STATUSES, CRM_STAGE_KINDS } from '../../crm/crm.types.js';
import { SALES_ITEM_COST_NOTE } from '../sales/sales.schemas.js';

/**
 * F2-C7: validação (zod, estrita) e documentação OpenAPI (esquema Fastify) da API do funil.
 *
 * A validação de verdade é o zod, no tratador, DEPOIS da decisão de acesso: quem não tem a ação
 * recebe 403 antes de qualquer 400. Os corpos do esquema Fastify são só documentação (sem
 * `required`, limites nem `additionalProperties: false`), como nas rotas de vendas (C4).
 * Identificadores são texto (até 100): id fora do formato responde 404/422 como o inexistente.
 * O motivo da perda é conferido pelo serviço (422 OPPORTUNITY_LOST_REASON_REQUIRED, nunca 400).
 */
const ID = z.string().trim().min(1).max(100);
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Data no formato AAAA-MM-DD.');
const CENTS = z.number().int().min(0).max(CRM_LIMITS.maxValueCents);
const BP = z.number().int().min(0).max(10000);
const NAME = z.string().trim().min(1).max(CRM_LIMITS.maxNameLength);
const TITLE = z.string().trim().min(1).max(CRM_LIMITS.maxTitleLength);
const SHORT = z.string().max(CRM_LIMITS.maxTitleLength);
const TEXT = z.string().max(CRM_LIMITS.maxTextLength);
const REASON = z.string().max(CRM_LIMITS.maxReasonLength);
const IDEMPOTENCY_KEY = z.string().trim().min(8).max(200);

export const companyQuerySchema = z.object({ companyId: z.string().trim().min(1).max(200).optional() }).strict();
export const idParamsSchema = z.object({ id: ID }).strict();

const stageInputSchema = z.object({
  name: NAME,
  kind: z.enum(CRM_STAGE_KINDS),
  probabilityBp: BP.optional(),
}).strict();

export const createPipelineBodySchema = z.object({
  name: NAME,
  stages: z.array(stageInputSchema).min(1).max(CRM_LIMITS.maxStagesPerPipeline).optional(),
}).strict();

export const updatePipelineBodySchema = z.object({ name: NAME.optional() }).strict();

export const reorderStagesBodySchema = z.object({
  positions: z.array(ID).min(1).max(CRM_LIMITS.maxStagesPerPipeline),
}).strict();

export const createStageBodySchema = stageInputSchema.extend({
  pipelineId: ID,
  position: z.number().int().min(0).max(CRM_LIMITS.maxStagesPerPipeline).optional(),
}).strict();

export const updateStageBodySchema = z.object({
  name: NAME.optional(),
  probabilityBp: BP.optional(),
}).strict();

export const listOpportunitiesQuerySchema = z.object({
  companyId: z.string().trim().min(1).max(200).optional(),
  pipelineId: ID.optional(),
  stageId: ID.optional(),
  salespersonId: ID.optional(),
  partyId: ID.optional(),
  status: z.enum(CRM_OPPORTUNITY_STATUSES).optional(),
  q: z.string().max(200).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
}).strict();

export const createOpportunityBodySchema = z.object({
  idempotencyKey: IDEMPOTENCY_KEY.optional(),
  pipelineId: ID.optional(),
  stageId: ID.optional(),
  partyId: ID.optional(),
  contactName: SHORT.optional(),
  title: TITLE,
  valueCents: CENTS.optional(),
  expectedCloseDate: DATE.optional(),
  salespersonId: ID.optional(),
  notes: TEXT.optional(),
  lostReason: REASON.optional(),
}).strict();

export const updateOpportunityBodySchema = z.object({
  title: TITLE.optional(),
  valueCents: CENTS.optional(),
  partyId: ID.nullable().optional(),
  contactName: SHORT.nullable().optional(),
  expectedCloseDate: DATE.nullable().optional(),
  salespersonId: ID.nullable().optional(),
  notes: TEXT.nullable().optional(),
}).strict();

export const moveOpportunityBodySchema = z.object({
  stageId: ID,
  position: z.number().int().min(0).max(1_000_000).optional(),
  lostReason: REASON.optional(),
}).strict();

const quoteItemSchema = z.object({
  itemId: ID,
  variantId: ID.optional(),
  description: z.string().max(SALES_LIMITS.maxDescriptionLength).optional(),
  quantity: z.string().trim().min(1).max(20),
  unitPriceCents: CENTS.optional(),
  discountCents: CENTS.optional(),
}).strict();

export const quoteOpportunityBodySchema = z.object({
  idempotencyKey: IDEMPOTENCY_KEY,
  items: z.array(quoteItemSchema).max(SALES_LIMITS.maxItems).default([]),
  priceListId: ID.optional(),
  validUntil: DATE.optional(),
  notes: z.string().max(SALES_LIMITS.maxNotesLength).optional(),
}).strict();

export const loseOpportunityBodySchema = z.object({ reason: REASON.optional() }).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (documentação; a validação é o zod acima)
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

const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'CRM_INVALID', 'CRM_PATCH_EMPTY'], 'Pedido inválido: campo fora do formato ou nada para alterar');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'SALES_DISCOUNT_APPROVAL_REQUIRED'],
  'O perfil de acesso não permite a ação (vendas para oportunidades, configurações para funis e etapas) ou só nos registros próprios');
const E404 = errorEnvelope(404, ['OPPORTUNITY_NOT_FOUND', 'CRM_PIPELINE_NOT_FOUND', 'CRM_STAGE_NOT_FOUND'], 'Oportunidade, funil ou etapa não encontrados (ou de outra empresa; oportunidade de outro vendedor para "só os seus")');
const E409 = errorEnvelope(409, ['STAGE_NOT_EMPTY', 'CRM_PIPELINE_NOT_EMPTY', 'CRM_PIPELINE_IS_DEFAULT', 'CRM_PIPELINE_LIMIT', 'CRM_STAGE_LIMIT', 'CRM_STAGE_KIND_REQUIRED',
  'CRM_NAME_DUPLICATE', 'CRM_ID_DUPLICATE', 'OPPORTUNITY_CLOSED', 'OPPORTUNITY_QUOTE_UNAVAILABLE', 'SALES_IDEMPOTENCY_KEY_REUSED'],
  'Etapa ou funil ainda em uso, limite atingido, nome repetido ou oportunidade já fechada');
const E422 = errorEnvelope(422, ['OPPORTUNITY_PARTY_REQUIRED', 'OPPORTUNITY_PARTY_NOT_FOUND', 'OPPORTUNITY_SALESPERSON_NOT_FOUND', 'OPPORTUNITY_LOST_REASON_REQUIRED',
  'OPPORTUNITY_QUOTE_ITEMS_REQUIRED', 'CRM_STAGE_INVALID', 'CRM_STAGE_ORDER_MISMATCH', 'SALES_PARTY_NOT_CUSTOMER', 'SALES_ITEM_INACTIVE', 'SALES_ITEM_NOT_FOUND',
  'SALES_PRICE_LIST_NOT_FOUND', 'SALES_DATE_INVALID', 'SALES_QUANTITY_INVALID'],
  'Cliente, vendedor, etapa ou itens inválidos, ou motivo da perda ausente');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A auditoria não gravou; nada foi alterado');

const security = [{ bearerAuth: [] }];
const tags = ['crm'];
const id = { type: 'object', properties: { id: { type: 'string', description: 'UUID' } } } as const;

const stageDoc = { type: 'object', additionalProperties: true, description: '{ name, kind: aberta | ganha | perdida, probabilityBp? (0 a 10000) }' } as const;

const opportunityBodyDoc = {
  type: 'object',
  properties: {
    idempotencyKey: { type: 'string', description: '8 a 200 caracteres; repetir devolve a mesma oportunidade (só no POST).' },
    pipelineId: { type: 'string', description: 'Padrão: o funil padrão (só no POST).' },
    stageId: { type: 'string', description: 'Padrão: a 1ª etapa aberta do funil (só no POST; depois, use /move).' },
    partyId: { type: 'string', nullable: true, description: 'Pessoa (cliente); obrigatória para gerar orçamento.' },
    contactName: { type: 'string', nullable: true, description: 'Nome do contato quando ainda não há cadastro.' },
    title: { type: 'string' },
    valueCents: { type: 'integer', description: 'Valor estimado em centavos.' },
    expectedCloseDate: { type: 'string', nullable: true, description: 'AAAA-MM-DD.' },
    salespersonId: { type: 'string', nullable: true, description: 'Vendedor; o dono ("só os seus") passa a ser o usuário dele.' },
    notes: { type: 'string', nullable: true },
    lostReason: { type: 'string', description: 'Só no POST direto numa etapa de perda.' },
  },
} as const;

export const listPipelinesRouteSchema = {
  tags, security,
  summary: 'Lista os funis da empresa com as etapas (o padrão nasce na primeira leitura)',
  response: { 200: ok('{ items: funis com stages }'), 401: E401, 403: E403, 503: E503 },
} as const;

export const createPipelineRouteSchema = {
  tags, security,
  summary: 'Cria um funil (sem etapas informadas, copia as 5 padrão)',
  description: 'Exige settings.edit. O funil precisa de ao menos uma etapa aberta, uma de ganho e uma de perda.',
  body: { type: 'object', properties: { name: { type: 'string' }, stages: { type: 'array', items: stageDoc } } },
  response: { 201: ok('O funil criado'), 400: E400, 401: E401, 403: E403, 409: E409, 503: E503 },
} as const;

export const updatePipelineRouteSchema = {
  tags, security,
  summary: 'Renomeia o funil',
  params: id,
  body: { type: 'object', properties: { name: { type: 'string' } } },
  response: { 200: ok('O funil'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const deletePipelineRouteSchema = {
  tags, security,
  summary: 'Exclui o funil (o padrão e o funil com oportunidades não saem)',
  params: id,
  response: { 200: ok('{ deleted: true }'), 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const reorderStagesRouteSchema = {
  tags, security,
  summary: 'Reordena as etapas do funil (positions = todos os ids das etapas, na nova ordem)',
  params: id,
  body: { type: 'object', properties: { positions: { type: 'array', items: { type: 'string' } } } },
  response: { 200: ok('O funil'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422, 503: E503 },
} as const;

export const createStageRouteSchema = {
  tags, security,
  summary: 'Cria uma etapa no funil (na posição pedida; padrão no fim)',
  body: { type: 'object', properties: { pipelineId: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string', enum: [...CRM_STAGE_KINDS] }, probabilityBp: { type: 'integer' }, position: { type: 'integer' } } },
  response: { 201: ok('A etapa criada'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const updateStageRouteSchema = {
  tags, security,
  summary: 'Renomeia a etapa ou muda a probabilidade',
  params: id,
  body: { type: 'object', properties: { name: { type: 'string' }, probabilityBp: { type: 'integer' } } },
  response: { 200: ok('A etapa'), 400: E400, 401: E401, 403: E403, 404: E404, 503: E503 },
} as const;

export const deleteStageRouteSchema = {
  tags, security,
  summary: 'Exclui a etapa (só vazia; o funil mantém uma etapa de cada tipo)',
  params: id,
  response: { 200: ok('{ deleted: true }'), 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const listOpportunitiesRouteSchema = {
  tags, security,
  summary: 'Lista oportunidades (Kanban): por funil, etapa, vendedor, pessoa, estado e texto',
  description: 'Query: pipelineId, stageId, salespersonId, partyId, status, q, page, pageSize (até 500). Exige sales.view; "só os seus" filtra a lista E o total pelo dono. '
    + 'Oportunidade com orçamento já convertido em venda aparece como ganha.',
  response: { 200: ok('{ items, total, page, pageSize }'), 400: E400, 401: E401, 403: E403, 503: E503 },
} as const;

export const getOpportunityRouteSchema = {
  tags, security,
  summary: 'Lê a oportunidade com o histórico de etapas',
  params: id,
  response: { 200: ok('{ opportunity, history }'), 401: E401, 403: E403, 404: E404, 503: E503 },
} as const;

export const createOpportunityRouteSchema = {
  tags, security,
  summary: 'Cria uma oportunidade (padrão: 1ª etapa aberta do funil padrão)',
  body: opportunityBodyDoc,
  response: { 201: ok('A oportunidade criada'), 400: E400, 401: E401, 403: E403, 409: E409, 422: E422, 503: E503 },
} as const;

export const updateOpportunityRouteSchema = {
  tags, security,
  summary: 'Altera a oportunidade (null limpa o campo); etapa e estado mudam por /move, /win e /lose',
  params: id,
  body: opportunityBodyDoc,
  response: { 200: ok('A oportunidade'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422, 503: E503 },
} as const;

export const deleteOpportunityRouteSchema = {
  tags, security,
  summary: 'Exclui a oportunidade (exclusão lógica; exige sales.delete)',
  params: id,
  response: { 200: ok('{ deleted: true }'), 401: E401, 403: E403, 404: E404, 503: E503 },
} as const;

export const moveOpportunityRouteSchema = {
  tags, security,
  summary: 'Move para a etapa, na posição pedida (grava histórico); etapa de ganho fecha como ganha, de perda exige lostReason',
  params: id,
  body: { type: 'object', properties: { stageId: { type: 'string' }, position: { type: 'integer' }, lostReason: { type: 'string' } } },
  response: { 200: ok('A oportunidade'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422, 503: E503 },
} as const;

export const quoteOpportunityRouteSchema = {
  tags, security,
  summary: 'Gera o orçamento (origem funil) com a pessoa e o vendedor da oportunidade e move para "Proposta"',
  description: 'Exige pessoa vinculada (422 OPPORTUNITY_PARTY_REQUIRED) e ao menos um item. Repetir devolve o MESMO orçamento. '
    + 'O orçamento segue as regras da API de vendas (alçada de desconto, cliente ativo). Converter o orçamento em venda marca a oportunidade como ganha.',
  params: id,
  body: { type: 'object', properties: { idempotencyKey: { type: 'string' }, items: { type: 'array', items: { type: 'object', additionalProperties: true } }, priceListId: { type: 'string' }, validUntil: { type: 'string' }, notes: { type: 'string' } } },
  response: { 200: ok(`{ opportunity, quote }. ${SALES_ITEM_COST_NOTE}`), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

export const winOpportunityRouteSchema = {
  tags, security,
  summary: 'Marca como ganha (etapa de ganho do funil)',
  params: id,
  response: { 200: ok('A oportunidade'), 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const loseOpportunityRouteSchema = {
  tags, security,
  summary: 'Marca como perdida com motivo (obrigatório: 422 sem ele)',
  params: id,
  body: { type: 'object', properties: { reason: { type: 'string' } } },
  response: { 200: ok('A oportunidade'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;
