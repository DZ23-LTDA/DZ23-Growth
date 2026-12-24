import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { INVENTORY_ANALYTICS_ERROR_CODES, InventoryAnalyticsService, inventoryAnalyticsErrorStatus, postgresInventoryAnalyticsBackend } from '../inventory/analytics/index.js';
import { canViewInventoryCost } from '../inventory/ledger/index.js';
import { postgresBlindCounts, seesBlindCounts } from './inventory-blind-count.js';
import { inventoryAccessFirst as accessFirst, inventorySessionOf as sessionOf, inventoryUnitAllowed as unitAllowed } from './inventory-route-access.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AnalyticsBaseQuery, AnalyticsContext, InventoryAnalyticsBackend } from '../inventory/analytics/index.js';

/**
 * F5-B7: indicadores de estoque (REQ-F5-027, 028, 029, 103). Só leitura: nada é gravado, nenhuma trilha.
 *
 *   GET /api/inventory/v2/analytics/abc            estoque: ver   curva ABC do consumo do período (valor; sem custo, quantidade)
 *   GET /api/inventory/v2/analytics/turnover       estoque: ver   giro (custo das saídas ÷ estoque médio) e cobertura em dias
 *   GET /api/inventory/v2/analytics/replenishment  estoque: ver   mínimo/máximo e sugestão de compra (só quantidades)
 *
 * Consulta: from, to (AAAA-MM-DD, data de negócio no fuso da empresa; padrão: últimos 30 dias até hoje; até 366 dias), locationId,
 * productId, page, pageSize (1–200); `basis` (valor | quantidade) só na ABC; `onlySuggested` (true | false) só na reposição.
 * Ordem (padrão de rota da F4): sessão (401) → empresa → RBAC → perfil (403 ACCESS_*, no `preValidation`, antes de validar a
 * consulta e antes de qualquer leitura) → zod (400) → unidade do usuário (o dono vê todas; os outros, depósitos sem unidade e os
 * das suas unidades; `locationId` fora disso → 404 igual ao inexistente) → uma transação de leitura (Postgres: REPEATABLE READ
 * READ ONLY). Valores só para quem pode ver custo (R-F5-08), cortados no servidor.
 * FIX-O11A (REQ-F5-025): contagem cega ativa num depósito do recorte → para quem não aprova inventário o produto vem no giro e na
 * reposição SEM o saldo e o que o deduziria (`blindCount: true`; total de valor do giro nulo; fora do "só sugeridos"). A ABC
 * (consumo do período, sem saldo) não muda.
 * Junção: `app.ts` chama `registerInventoryAnalyticsRoutes(app, inventoryAnalytics)` depois de `registerAccessControl`.
 */
export type InventoryAnalyticsPluginDependencies = {
  /** Padrão: Postgres (`app.database`). App de teste: `inMemoryInventoryAnalyticsBackend(…)`. */
  backend?: InventoryAnalyticsBackend<unknown>;
  /** Relógio (gerado em, e "hoje" da empresa). Padrão: o do sistema. */
  now?: () => Date;
  /** Teto de produtos por consulta (padrão 10.000). */
  maxProducts?: number;
};

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const base = {
  from: DATE.optional(),
  to: DATE.optional(),
  locationId: UUID.optional(),
  productId: UUID.optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
};
const abcQuery = z.object({ ...base, basis: z.enum(['valor', 'quantidade']).optional() }).strict();
const turnoverQuery = z.object(base).strict();
const replenishmentQuery = z.object({ ...base, onlySuggested: z.enum(['true', 'false']).optional() }).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (o esquema Fastify só descreve; quem valida é o zod, depois do acesso)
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
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Consulta fora do formato (data, id, página ou campo desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, ['INVENTORY_LOCATION_NOT_FOUND'], 'Depósito não encontrado nesta empresa (ou de unidade fora do seu acesso)');
const E422 = errorEnvelope(422, INVENTORY_ANALYTICS_ERROR_CODES.filter((code) => inventoryAnalyticsErrorStatus(code) === 422),
  'Período impossível (início depois do fim, fim depois de hoje, data que não existe), período acima de 366 dias ou produtos demais no recorte');
const security = [{ bearerAuth: [] }];
const tags = ['Estoque'];
const response = { 200: ok('Indicador do estoque'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422 };
const FILTERS = 'Filtros: from, to (AAAA-MM-DD, data de negócio no fuso da empresa; padrão: os últimos 30 dias até hoje; até 366 dias), locationId, productId, '
  + 'page, pageSize (1–200). Exige estoque: ver. Cada resposta traz generatedAt, period, scope { locationIds, wholeCompany }, costVisible, source ("razão de estoque").';

const schemas = {
  abc: {
    tags, security, summary: 'Curva ABC do consumo do período',
    description: `${FILTERS} basis: valor (padrão para quem vê custo) | quantidade (sempre, para quem não vê custo). Consumo = vendas (Vendas e PDV), consumo de OS e de `
      + 'produção, menos estornos e devoluções; transferência entre depósitos não conta. Cortes A até 80% e B até 95% do acumulado (o produto que cruza o corte fica '
      + 'na classe de cima); empate pelo productId; produto sem movimento = C. Itens: { rank, productId, productName, cls, sharePpm, cumulativePpm, consumedQtyMilli, '
      + 'consumedValueCents (só com custo), noMovement }.',
    response,
  },
  turnover: {
    tags, security, summary: 'Giro e cobertura do estoque no período',
    description: `${FILTERS} Giro = custo das saídas ÷ estoque médio ((abertura + fechamento) ÷ 2), cobertura = fechamento × dias ÷ saída; textos com 2 casas. Estoque `
      + 'médio zero → giro nulo. Em quantidade sempre; em valor (bloco value e totals) só para quem vê custo e para a empresa inteira (o custo é por empresa): '
      + 'valueBasis empresa | indisponivel_por_deposito | sem_permissao.',
    response,
  },
  replenishment: {
    tags, security, summary: 'Mínimo, máximo e sugestão de compra',
    description: `${FILTERS} onlySuggested (true | false). Disponível = em mãos − reservado − bloqueado, sem lote vencido; a receber = pedidos de compra aprovados ou `
      + 'parcialmente recebidos (na unidade de estoque); sugestão = máximo − (disponível + a receber) quando o disponível está no mínimo ou abaixo, arredondada para '
      + 'cima ao múltiplo de compra (fator da linha de pedido mais recente), nunca negativa. Mínimo e máximo são da empresa (limitsScope). Só quantidades.',
    response,
  },
} as const;

/** Consulta validada → filtros do serviço (só os informados; ids em minúsculas). */
function baseOf(query: z.infer<typeof turnoverQuery>): AnalyticsBaseQuery {
  return {
    page: query.page, pageSize: query.pageSize,
    ...(query.from ? { from: query.from } : {}), ...(query.to ? { to: query.to } : {}),
    ...(query.locationId ? { locationId: query.locationId.toLowerCase() } : {}), ...(query.productId ? { productId: query.productId.toLowerCase() } : {}),
  };
}
/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerInventoryAnalyticsRoutes(app: FastifyInstance, dependencies: InventoryAnalyticsPluginDependencies = {}): Promise<void> {
  // FIX-O11A: o Postgres lê as contagens cegas no MESMO retrato da análise.
  const backend = dependencies.backend ?? ({ ...postgresInventoryAnalyticsBackend(app.database), blindCounts: postgresBlindCounts } as InventoryAnalyticsBackend<unknown>);
  const service = new InventoryAnalyticsService<unknown>({
    backend, ...(dependencies.now ? { now: dependencies.now } : {}), ...(dependencies.maxProducts ? { maxProducts: dependencies.maxProducts } : {}),
  });

  /** Quem pede: sessão já conferida no `preValidation`; custo pelo perfil (R-F5-08); unidade pelo RBAC (o dono vê todas). */
  const contextOf = async (request: FastifyRequest): Promise<AnalyticsContext> => {
    const session = sessionOf(request, 'workspace:data:read');
    const canViewCost = canViewInventoryCost(await requireCompanyWideAccess(request, { resource: 'inventory', action: 'view' }));
    const hideBlindCounts = !(await seesBlindCounts(request));
    return { scope: session.scope, canViewCost, hideBlindCounts, visible: (location) => unitAllowed(request, session, 'workspace:data:read', location.businessUnitId) };
  };

  app.get('/api/inventory/v2/analytics/abc', { schema: { ...schemas.abc, ...documentQuery(abcQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const query = abcQuery.parse(request.query ?? {});
    const report = await service.abc(await contextOf(request), { ...baseOf(query), ...(query.basis ? { basis: query.basis } : {}) });
    return successResponse(report, request.id);
  });

  app.get('/api/inventory/v2/analytics/turnover', { schema: { ...schemas.turnover, ...documentQuery(turnoverQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const query = turnoverQuery.parse(request.query ?? {});
    return successResponse(await service.turnover(await contextOf(request), baseOf(query)), request.id);
  });

  app.get('/api/inventory/v2/analytics/replenishment', { schema: { ...schemas.replenishment, ...documentQuery(replenishmentQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const query = replenishmentQuery.parse(request.query ?? {});
    return successResponse(await service.replenishment(await contextOf(request), { ...baseOf(query), onlySuggested: query.onlySuggested === 'true' }), request.id);
  });
}
