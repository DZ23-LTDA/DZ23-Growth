import { z } from 'zod';

import { COMMISSION_ENTRY_STATUSES, COMMISSION_PAGE_SIZE_MAX } from '../../commissions/index.js';

/**
 * F2-C6: validação (zod, estrita) e documentação OpenAPI (esquema Fastify) da API de comissões.
 * O zod roda no tratador DEPOIS da decisão de acesso (403 antes de qualquer 400); os esquemas do
 * Fastify são só documentação, sem `required` nem limites.
 */
function isRealDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Data no formato AAAA-MM-DD.').refine(isRealDate, 'Data que não existe no calendário.');
const UUID = z.string().uuid();
const companyId = z.string().max(200).optional();

export const listCommissionsQuerySchema = z.object({
  companyId,
  salespersonId: UUID.optional(),
  from: DATE.optional(),
  to: DATE.optional(),
  status: z.enum(COMMISSION_ENTRY_STATUSES).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(COMMISSION_PAGE_SIZE_MAX).default(50),
}).strict();

export const commissionSummaryQuerySchema = z.object({
  companyId,
  from: DATE.optional(),
  to: DATE.optional(),
}).strict();

export const companyQuerySchema = z.object({ companyId }).strict();

export const createPayoutBodySchema = z.object({
  salespersonId: UUID,
  from: DATE,
  to: DATE,
  dueDate: DATE,
  idempotencyKey: z.string().trim().min(8).max(200),
}).strict();

export const cancelPayoutBodySchema = z.object({ reason: z.string().trim().max(500).optional() }).strict();

export const payoutIdParamsSchema = z.object({ id: z.string().max(100) }).strict();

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

const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido: data fora do formato ou do calendário, estado desconhecido, chave curta');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite ver (commissions.view) ou pagar (commissions.approve) comissões');
const E404 = errorEnvelope(404, ['COMMISSION_PAYOUT_NOT_FOUND'], 'Pagamento não encontrado (ou de outra empresa)');
const E409 = errorEnvelope(409, ['COMMISSION_IDEMPOTENCY_KEY_REUSED', 'COMMISSION_PAYOUT_NOT_OPEN', 'COMMISSION_PAYOUT_ALREADY_PAID', 'COMMISSION_PAYOUT_HAS_REVERSED_SALE', 'COMMISSION_PAYOUT_PAYABLE_MISSING', 'COMMISSION_PAYOUT_PARTIALLY_PAID'], 'Chave usada em outro pagamento, pagamento não aberto, título já pago (inteiro ou em parte), com venda estornada ou título sumido do Financeiro (falha fechada)');
const E422 = errorEnvelope(422, ['COMMISSION_PERIOD_INVALID', 'COMMISSION_SALESPERSON_NOT_FOUND', 'COMMISSION_NOTHING_TO_PAY'], 'Período invertido, vendedor de fora da empresa ou nada liberado a pagar');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A auditoria não gravou; nada foi alterado');

const security = [{ bearerAuth: [] }];
const tags = ['commissions'];
const date = { type: 'string', description: 'AAAA-MM-DD' } as const;

export const listCommissionsRouteSchema = {
  tags, security,
  summary: 'Lista as comissões da empresa (com o liberado e o que falta pagar)',
  description: 'Query: salespersonId, from, to (data de emissão da venda), status (prevista | paga | estornada), page, pageSize (até 200). '
    + 'Exige commissions.view; "só os seus" (vendedor) lista só as próprias. releasedCents: faturamento libera tudo na confirmação; recebimento, proporcional ao recebido.',
  response: { 200: ok('{ items, total, page, pageSize }'), 400: E400, 401: E401, 403: E403, 422: E422 },
} as const;

export const commissionSummaryRouteSchema = {
  tags, security,
  summary: 'Resumo das comissões por vendedor: prevista, liberada, paga e a pagar',
  description: 'Query: from, to. "Só os seus" resume só as próprias, inclusive nos totais.',
  response: { 200: ok('{ items, totals }'), 400: E400, 401: E401, 403: E403, 422: E422 },
} as const;

export const createPayoutRouteSchema = {
  tags, security,
  summary: 'Paga a comissão liberada de um vendedor num período (cria um título a pagar)',
  description: 'Exige commissions.approve. Soma só o liberado e ainda não pago das vendas do período e todo estorno pendente; cria UM título a pagar '
    + 'no Financeiro (direction pagar, origin comissao) e marca as entradas. A mesma idempotencyKey devolve o mesmo pagamento.',
  body: {
    type: 'object',
    properties: {
      salespersonId: { type: 'string' },
      from: date,
      to: date,
      dueDate: date,
      idempotencyKey: { type: 'string', description: '8 a 200 caracteres.' },
    },
  },
  response: { 201: ok('{ payout }'), 400: E400, 401: E401, 403: E403, 409: E409, 422: E422, 503: E503 },
} as const;

export const cancelPayoutRouteSchema = {
  tags, security,
  summary: 'Cancela um pagamento de comissão ainda não pago no Financeiro',
  description: 'Exige commissions.approve. Só com o título a pagar aberto: cancela o título e devolve as entradas a prevista.',
  params: { type: 'object', properties: { id: { type: 'string', description: 'UUID do pagamento' } } },
  body: { type: 'object', properties: { reason: { type: 'string' } } },
  response: { 200: ok('{ payout }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;
