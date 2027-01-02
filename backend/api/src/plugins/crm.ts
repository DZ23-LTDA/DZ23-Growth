import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { CrmService, drizzleCrmStore, postgresCrmLookups, salesQuoteGateway } from '../crm/crm.service.js';
import {
  crmAccessFirst,
  handleCreateOpportunity,
  handleCreatePipeline,
  handleCreateStage,
  handleDeleteOpportunity,
  handleDeletePipeline,
  handleDeleteStage,
  handleGetOpportunity,
  handleListOpportunities,
  handleListPipelines,
  handleLoseOpportunity,
  handleMoveOpportunity,
  handleQuoteOpportunity,
  handleReorderStages,
  handleUpdateOpportunity,
  handleUpdatePipeline,
  handleUpdateStage,
  handleWinOpportunity,
} from '../routes/crm/crm.handlers.js';
import {
  createOpportunityRouteSchema,
  createPipelineRouteSchema,
  createStageRouteSchema,
  deleteOpportunityRouteSchema,
  deletePipelineRouteSchema,
  deleteStageRouteSchema,
  getOpportunityRouteSchema,
  listOpportunitiesRouteSchema,
  listPipelinesRouteSchema,
  loseOpportunityRouteSchema,
  moveOpportunityRouteSchema,
  quoteOpportunityRouteSchema,
  reorderStagesRouteSchema,
  updateOpportunityRouteSchema,
  updatePipelineRouteSchema,
  updateStageRouteSchema,
  winOpportunityRouteSchema,
} from '../routes/crm/crm.schemas.js';
import { appBuyerNature } from '../fiscal/origins/buyer-nature.js';
import { liveSaleEmitter } from '../fiscal/origins/sale-emitter.js';
import { postgresSalePricePort } from '../fiscal/origins/sale-price.js';
import { NoopInventoryPort } from '../sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../sales/sales.service.js';
import { defaultFiscalPreviewService, postgresFiscalPreviewContext } from './fiscal-preview.js';

import type { FastifyInstance } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { CrmLookups, CrmQuoteGateway, CrmStore } from '../crm/crm.service.js';
import type { SalesPluginDependencies } from './sales.js';
import type { SalePricePort } from '../sales/sale-price.port.js';
import type { SalesStore } from '../sales/sales.service.js';

export type CrmPluginDependencies = {
  /**
   * As MESMAS dependências de vendas ligadas em `registerSalesRoutes` (C4): o orçamento do funil
   * nasce pelo `SalesService` com as mesmas portas e o mesmo armazenamento. Portas obrigatórias;
   * sem `store`/`lookups`: Postgres.
   */
  sales: Pick<SalesPluginDependencies, 'receivables' | 'commissions'> & Partial<Pick<SalesPluginDependencies, 'inventory' | 'store' | 'lookups' | 'today' | 'price'>>;
  /** Sem ele: Postgres (`app.database`, Drizzle, RLS por empresa). App de teste: `inMemoryCrmStore()`. */
  store?: CrmStore<unknown>;
  /** Pessoa e vendedor. Sem elas: Postgres. */
  lookups?: CrmLookups;
  /** Troca a porta de vendas inteira (testes); sem ela, monta sobre `sales`. */
  quotes?: CrmQuoteGateway;
  /** Sem ela: a trilha da app (`app.auditTrail`). Sem nenhuma, toda escrita responde 503 (falha fechada). */
  audit?: AuditSink;
};

/**
 * F2-C7: funil (CRM).
 *
 *   GET    /api/crm/pipelines                          (funil padrão nasce aqui)     sales: ver
 *   POST   /api/crm/pipelines                          → 201                          settings: editar
 *   PATCH  /api/crm/pipelines/:id                                                     settings: editar
 *   DELETE /api/crm/pipelines/:id                                                     settings: editar
 *   POST   /api/crm/pipelines/:id/reorder-stages       { positions[] }                settings: editar
 *   POST   /api/crm/stages                             → 201                          settings: editar
 *   PATCH  /api/crm/stages/:id                                                        settings: editar
 *   DELETE /api/crm/stages/:id                         (só vazia)                     settings: editar
 *   GET    /api/crm/opportunities?pipelineId=&stageId=&salespersonId=&partyId=&status=&q=   sales: ver
 *   GET    /api/crm/opportunities/:id                  (com histórico)                sales: ver
 *   POST   /api/crm/opportunities                      → 201                          sales: criar
 *   PATCH  /api/crm/opportunities/:id                                                 sales: editar
 *   DELETE /api/crm/opportunities/:id                                                 sales: excluir
 *   POST   /api/crm/opportunities/:id/move             { stageId, position, lostReason? }  sales: editar
 *   POST   /api/crm/opportunities/:id/quote            { idempotencyKey, items }      sales: criar
 *   POST   /api/crm/opportunities/:id/win                                             sales: editar
 *   POST   /api/crm/opportunities/:id/lose             { reason }                     sales: editar
 *
 * Acesso: fragmento `f2-funil` do inventário de rotas. Junção: `app.ts` chama
 * `registerCrmRoutes(app, { sales: { receivables, commissions } })` (as mesmas portas da C4) depois
 * do controle de acesso e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export async function registerCrmRoutes(app: FastifyInstance, dependencies: CrmPluginDependencies): Promise<void> {
  if (!dependencies?.quotes && (!dependencies?.sales?.receivables || !dependencies.sales.commissions)) throw new Error('CRM_SALES_PORTS_REQUIRED');
  const quotes = dependencies.quotes ?? (() => {
    const store = dependencies.sales.store ?? (postgresSalesStore(app.database) as SalesStore<unknown>);
    // R27: o orçamento do funil soma o imposto por fora pela mesma conta da tela de Vendas; com `store` informado (app de teste), nenhuma.
    const clock = { now: () => new Date() };
    const price = dependencies.sales.price
      ?? (dependencies.sales.store ? undefined : postgresSalePricePort(app.database, defaultFiscalPreviewService(app, clock), postgresFiscalPreviewContext(app, clock), clock, liveSaleEmitter(() => app.fiscalProviders.router), appBuyerNature(app, clock)) as SalePricePort<unknown>);
    const sales = new SalesService<unknown>({
      store,
      lookups: dependencies.sales.lookups ?? postgresSalesLookups(app.database),
      receivables: dependencies.sales.receivables,
      commissions: dependencies.sales.commissions,
      inventory: dependencies.sales.inventory ?? new NoopInventoryPort(),
      ...(dependencies.sales.today ? { today: dependencies.sales.today } : {}),
      ...(price ? { price } : {}),
    });
    return salesQuoteGateway(sales, store.repository);
  })();
  const service = new CrmService<unknown>({
    store: dependencies.store ?? (drizzleCrmStore(app.database) as CrmStore<unknown>),
    lookups: dependencies.lookups ?? postgresCrmLookups(app.database),
    quotes,
  });
  const routeDependencies = { service, audit: dependencies.audit ?? auditSinkOf(app), ...(dependencies.store ? {} : { database: app.database }) };

  app.get('/api/crm/pipelines', { schema: listPipelinesRouteSchema, preValidation: crmAccessFirst('sales', 'view') },
    async (request) => handleListPipelines(request, routeDependencies));
  app.post('/api/crm/pipelines', { schema: createPipelineRouteSchema, preValidation: crmAccessFirst('settings', 'edit') },
    async (request, reply) => handleCreatePipeline(request, reply, routeDependencies));
  app.patch('/api/crm/pipelines/:id', { schema: updatePipelineRouteSchema, preValidation: crmAccessFirst('settings', 'edit') },
    async (request) => handleUpdatePipeline(request, routeDependencies));
  app.delete('/api/crm/pipelines/:id', { schema: deletePipelineRouteSchema, preValidation: crmAccessFirst('settings', 'edit') },
    async (request) => handleDeletePipeline(request, routeDependencies));
  app.post('/api/crm/pipelines/:id/reorder-stages', { schema: reorderStagesRouteSchema, preValidation: crmAccessFirst('settings', 'edit') },
    async (request) => handleReorderStages(request, routeDependencies));

  app.post('/api/crm/stages', { schema: createStageRouteSchema, preValidation: crmAccessFirst('settings', 'edit') },
    async (request, reply) => handleCreateStage(request, reply, routeDependencies));
  app.patch('/api/crm/stages/:id', { schema: updateStageRouteSchema, preValidation: crmAccessFirst('settings', 'edit') },
    async (request) => handleUpdateStage(request, routeDependencies));
  app.delete('/api/crm/stages/:id', { schema: deleteStageRouteSchema, preValidation: crmAccessFirst('settings', 'edit') },
    async (request) => handleDeleteStage(request, routeDependencies));

  app.get('/api/crm/opportunities', { schema: listOpportunitiesRouteSchema, preValidation: crmAccessFirst('sales', 'view') },
    async (request) => handleListOpportunities(request, routeDependencies));
  app.get('/api/crm/opportunities/:id', { schema: getOpportunityRouteSchema, preValidation: crmAccessFirst('sales', 'view') },
    async (request) => handleGetOpportunity(request, routeDependencies));
  app.post('/api/crm/opportunities', { schema: createOpportunityRouteSchema, preValidation: crmAccessFirst('sales', 'create') },
    async (request, reply) => handleCreateOpportunity(request, reply, routeDependencies));
  app.patch('/api/crm/opportunities/:id', { schema: updateOpportunityRouteSchema, preValidation: crmAccessFirst('sales', 'edit') },
    async (request) => handleUpdateOpportunity(request, routeDependencies));
  app.delete('/api/crm/opportunities/:id', { schema: deleteOpportunityRouteSchema, preValidation: crmAccessFirst('sales', 'delete') },
    async (request) => handleDeleteOpportunity(request, routeDependencies));
  app.post('/api/crm/opportunities/:id/move', { schema: moveOpportunityRouteSchema, preValidation: crmAccessFirst('sales', 'edit') },
    async (request) => handleMoveOpportunity(request, routeDependencies));
  app.post('/api/crm/opportunities/:id/quote', { schema: quoteOpportunityRouteSchema, preValidation: crmAccessFirst('sales', 'create') },
    async (request) => handleQuoteOpportunity(request, routeDependencies));
  app.post('/api/crm/opportunities/:id/win', { schema: winOpportunityRouteSchema, preValidation: crmAccessFirst('sales', 'edit') },
    async (request) => handleWinOpportunity(request, routeDependencies));
  app.post('/api/crm/opportunities/:id/lose', { schema: loseOpportunityRouteSchema, preValidation: crmAccessFirst('sales', 'edit') },
    async (request) => handleLoseOpportunity(request, routeDependencies));
}
