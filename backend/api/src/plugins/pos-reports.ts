import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { POS_SALES_REPORT_ERROR_CODES, PosSalesReportService, PostgresPosSalesReportReader, posSalesReportErrorStatus } from '../pos/reports/index.js';
import { POS_PAYMENT_METHODS } from '../pos/sales-v2/index.js';
import { requirePosModule } from '../routes/pos/pos-module.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { companyBusinessUnitIds } from './pos-v2-sales.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { PosSalesReportFilter, PosSalesReportReader, PosSalesReportScope } from '../pos/reports/index.js';

/**
 * F5-R1: relatório de vendas do caixa (PDV v2), calculado no servidor — substitui a antiga aba "Relatórios" do caixa (somava no
 * navegador; saiu na F5-L1).
 *
 *   GET /api/pos/v2/reports/sales       caixa: ver   { from, to, timeZone, generatedAt, ownOnly, filters, totals, byPayment, bySeller, byProduct }
 *   GET /api/pos/v2/reports/sales.csv   caixa: ver   CSV venda a venda (BOM, ";", cabeçalho fixo), gerado no servidor
 *
 * Consulta: from e to (AAAA-MM-DD, obrigatórios; dias no fuso da empresa; até 366 dias), shiftId?, terminalId?, sellerId? (o dono do
 * turno). Ordem (padrão de rota da F4): sessão (401) → empresa ativa → RBAC `workspace:data:read` → perfil (403 ACCESS_*) → módulo PDV
 * ligado — tudo no `preValidation`, antes de ler a consulta e de qualquer leitura que revele existência — → zod estrito (400) → leitura
 * numa transação da empresa. "Só os seus": só as vendas dos turnos que a pessoa abriu; outro vendedor, ou turno de outro operador,
 * = 404 igual ao inexistente. Unidade de negócio: a lista da sessão vai SEMPRE como lista; só o DONO vê todas as unidades.
 * Inventário de acesso: fragmento `f5-pdv-relatorio`. Junção: `app.ts` chama `registerPosReportsRoutes(app, posReports)` depois de
 * `registerPosOverviewRoutes` (usa `app.access` e `app.database`).
 */
export type PosReportsPluginDependencies = {
  /** Padrão: Postgres (`app.database`). */
  reader?: PosSalesReportReader;
  /** Módulo PDV ligado na empresa e na licença. Padrão: `requirePosModule`. */
  requireModule?: (app: FastifyInstance, scope: PosSalesReportScope) => Promise<void>;
  /** Unidades da empresa, para o dono (padrão: lê no Postgres). */
  ownerBusinessUnitIds?: (scope: { tenantId: string; companyId: string }) => Promise<string[]>;
  now?: () => Date;
};

function isCalendarDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Data no formato AAAA-MM-DD.').refine(isCalendarDate, 'Data que não existe no calendário.');
const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
export const posSalesReportQuerySchema = z.object({
  from: DATE,
  to: DATE,
  shiftId: UUID.optional(),
  terminalId: UUID.optional(),
  sellerId: z.string().trim().min(1).max(200).optional(),
}).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (o esquema Fastify descreve e fecha a resposta 200; quem valida a consulta é o zod, depois do acesso)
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

const CENTS = { type: 'integer' } as const;
const COUNT = { type: 'integer', minimum: 0 } as const;
const NULLABLE_TEXT = { type: ['string', 'null'] } as const;

const reportSchema = {
  type: 'object',
  required: ['from', 'to', 'timeZone', 'generatedAt', 'ownOnly', 'filters', 'totals', 'byPayment', 'bySeller', 'byProduct'],
  additionalProperties: false,
  properties: {
    from: { type: 'string' },
    to: { type: 'string' },
    timeZone: { type: 'string' },
    generatedAt: { type: 'string', format: 'date-time' },
    ownOnly: { type: 'boolean' },
    filters: {
      type: 'object', required: ['shiftId', 'terminalId', 'sellerId'], additionalProperties: false,
      properties: { shiftId: NULLABLE_TEXT, terminalId: NULLABLE_TEXT, sellerId: NULLABLE_TEXT },
    },
    totals: {
      type: 'object',
      required: ['salesCount', 'totalCents', 'discountCents', 'averageTicketCents', 'canceledCount', 'canceledTotalCents'],
      additionalProperties: false,
      properties: {
        salesCount: COUNT, totalCents: CENTS, discountCents: CENTS, averageTicketCents: CENTS, canceledCount: COUNT, canceledTotalCents: CENTS,
      },
    },
    byPayment: {
      type: 'array',
      items: {
        type: 'object', required: ['method', 'salesCount', 'amountCents'], additionalProperties: false,
        properties: { method: { type: 'string', enum: [...POS_PAYMENT_METHODS] }, salesCount: COUNT, amountCents: CENTS },
      },
    },
    bySeller: {
      type: 'array',
      items: {
        type: 'object', required: ['sellerId', 'sellerName', 'salesCount', 'totalCents', 'discountCents'], additionalProperties: false,
        properties: { sellerId: NULLABLE_TEXT, sellerName: { type: 'string' }, salesCount: COUNT, totalCents: CENTS, discountCents: CENTS },
      },
    },
    byProduct: {
      type: 'object', required: ['count', 'limit', 'items'], additionalProperties: false,
      properties: {
        count: COUNT,
        limit: COUNT,
        items: {
          type: 'array',
          items: {
            type: 'object', required: ['productId', 'name', 'qtyMilli', 'totalCents'], additionalProperties: false,
            properties: { productId: { type: 'string' }, name: { type: 'string' }, qtyMilli: { type: 'integer' }, totalCents: CENTS },
          },
        },
      },
    },
  },
} as const;

/** Só documentação (sem `required` nem `format`): quem valida é o zod, DEPOIS do acesso — o 403 vem antes de qualquer 400. */
const querystring = {
  type: 'object',
  properties: {
    from: { type: 'string', description: 'AAAA-MM-DD (dia no fuso da empresa), obrigatório' },
    to: { type: 'string', description: 'AAAA-MM-DD (dia no fuso da empresa), obrigatório; até 366 dias depois de from' },
    shiftId: { type: 'string', description: 'UUID do turno' },
    terminalId: { type: 'string', description: 'UUID do terminal' },
    sellerId: { type: 'string', description: 'Dono do turno (quem abriu). "Só os seus": só a própria pessoa' },
  },
} as const;

const codesWith = (status: number) => POS_SALES_REPORT_ERROR_CODES.filter((code) => posSalesReportErrorStatus(code) === status);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Consulta inválida: período ausente ou fora do formato, id fora do formato UUID ou campo desconhecido');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
// Sem `record`, `requireAccess` nunca nega por "só os seus" (o alheio é 404): ACCESS_OWN_ONLY não sai destas rotas.
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'MODULE_DISABLED'],
  'O perfil de acesso não permite ver o caixa (ACCESS_ACTION_DENIED), a empresa não é a da sessão ou o módulo PDV está desligado');
const E404 = errorEnvelope(404, codesWith(404), 'Vendedor, turno ou terminal não encontrado nesta empresa (ou de outro operador, para quem vê só os seus)');
const E422 = errorEnvelope(422, codesWith(422), 'Período invertido, maior que 366 dias ou com vendas demais (escolha um período menor)');

const description = 'Exige caixa: ver e o módulo PDV ligado. Vendas do PDV v2 feitas no período (dia em que a venda chegou ao servidor, no fuso da empresa). totals: salesCount e '
  + 'totalCents das vendas válidas, discountCents (descontos de linha + da venda), averageTicketCents (meio para o par), canceledCount e '
  + 'canceledTotalCents (canceladas, fora dos totais válidos); byPayment: { method, salesCount, amountCents } das válidas, troco descontado do '
  + 'dinheiro (a soma é totalCents); bySeller: { sellerId (quem abriu o turno), sellerName, salesCount, totalCents, discountCents }; byProduct: '
  + '{ count, limit, items [{ productId, name, qtyMilli, totalCents }] } com o desconto da venda rateado: count é o total de produtos '
  + 'diferentes e items traz só os limit mais vendidos; a soma de TODOS os produtos é totalCents (a de items só fecha quando count <= limit). '
  + '"Só os seus" (decidido pelo perfil, não é parâmetro; a resposta traz ownOnly: true): só as vendas dos turnos que a pessoa abriu; '
  + 'outro vendedor ou turno alheio = 404. Tudo em centavos e milésimos inteiros.';

const reportRouteSchema = {
  tags: ['PDV'],
  security: [{ bearerAuth: [] }],
  summary: 'Relatório de vendas do caixa (totais, cancelamentos, por forma de pagamento, vendedor e produto)',
  description,
  querystring,
  response: {
    200: {
      description: 'Relatório calculado no servidor',
      type: 'object',
      required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
      additionalProperties: false,
      properties: {
        success: { type: 'boolean', enum: [true] },
        data: reportSchema,
        error: { type: 'null' },
        meta: { type: 'object', additionalProperties: true },
        requestId: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
      },
    },
    400: E400, 401: E401, 403: E403, 404: E404, 422: E422,
  },
} as const;

const csvRouteSchema = {
  tags: ['PDV'],
  security: [{ bearerAuth: [] }],
  summary: 'Relatório de vendas do caixa em CSV, venda a venda (BOM, ";", cabeçalho fixo)',
  description: 'Mesma consulta e mesmo acesso de /api/pos/v2/reports/sales. Uma linha por venda do período (válidas e canceladas), em ordem de data: '
    + 'Data;Venda;Vendedor;Vendedor informado;Cliente;Terminal;Turno;Total (R$);Desconto (R$);Situação. Texto seguro para planilha.',
  querystring,
  response: {
    200: { description: 'Arquivo CSV (text/csv; charset=utf-8)', content: { 'text/csv': { schema: { type: 'string' } } } },
    400: E400, 401: E401, 403: E403, 404: E404, 422: E422,
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest): { scope: PosSalesReportScope; actorId: string } {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  // Unidades da sessão SEMPRE como lista (vazia = só registros sem unidade; nunca "sem filtro").
  const businessUnitIds = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  return { scope: { ...scope, businessUnitIds }, actorId: actor.id };
}

/** O relatório vale só nas próprias vendas (nenhuma concessão de "caixa: ver" é da empresa inteira e a pessoa não é o dono). */
function ownOnly(actorId: string, access: EffectiveAccess): boolean {
  return !decideAccess(actorId, access, { resource: 'pos', action: 'view', record: {} }).allowed;
}

function filterOf(raw: unknown): PosSalesReportFilter {
  const query = posSalesReportQuerySchema.parse(raw ?? {});
  return {
    from: query.from,
    to: query.to,
    ...(query.shiftId ? { shiftId: query.shiftId.toLowerCase() } : {}),
    ...(query.terminalId ? { terminalId: query.terminalId.toLowerCase() } : {}),
    ...(query.sellerId ? { sellerId: query.sellerId } : {}),
  };
}

export async function registerPosReportsRoutes(app: FastifyInstance, dependencies: PosReportsPluginDependencies = {}): Promise<void> {
  const service = new PosSalesReportService({
    reader: dependencies.reader ?? new PostgresPosSalesReportReader(app.database),
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const requireModule = dependencies.requireModule ?? requirePosModule;
  const ownerBusinessUnitIds = dependencies.ownerBusinessUnitIds ?? ((scope: { tenantId: string; companyId: string }) => companyBusinessUnitIds(app.database, scope));
  const decided = new WeakMap<FastifyRequest, { ownOnly: boolean; ownerUnits: string[] | null }>();

  /** Barreiras antes de ler a consulta: sessão → empresa → RBAC → perfil → módulo (+ unidades da empresa, só para o dono). */
  const accessFirst = async (request: FastifyRequest): Promise<void> => {
    const session = sessionOf(request);
    const access = await requireAccess(request, { resource: 'pos', action: 'view' });
    await requireModule(app, session.scope);
    const ownerUnits = access.isOwner === true ? await ownerBusinessUnitIds({ tenantId: session.scope.tenantId, companyId: session.scope.companyId }) : null;
    decided.set(request, { ownOnly: ownOnly(session.actorId, access), ownerUnits });
  };

  const contextOf = (request: FastifyRequest) => {
    const session = sessionOf(request);
    const choice = decided.get(request);
    if (!choice) throw new Error('POS_REPORT_ACCESS_NOT_RESOLVED');
    // Só o DONO vê todas as unidades (mesmo sem vínculo); para os outros, a lista da sessão — SEMPRE lista, mesmo vazia.
    const scope = choice.ownerUnits
      ? { ...session.scope, businessUnitIds: [...new Set([...session.scope.businessUnitIds, ...choice.ownerUnits])].sort() }
      : session.scope;
    return { scope, viewer: { actorId: session.actorId, ownOnly: choice.ownOnly } };
  };

  app.get('/api/pos/v2/reports/sales', { schema: reportRouteSchema, preValidation: accessFirst }, async (request) => {
    const filter = filterOf(request.query);
    const { scope, viewer } = contextOf(request);
    return successResponse(await service.report(scope, filter, viewer), request.id);
  });

  app.get('/api/pos/v2/reports/sales.csv', { schema: csvRouteSchema, preValidation: accessFirst }, async (request, reply) => {
    const filter = filterOf(request.query);
    const { scope, viewer } = contextOf(request);
    const file = await service.csv(scope, filter, viewer);
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${file.filename}"`)
      .header('cache-control', 'no-store')
      .send(file.body);
  });
}
