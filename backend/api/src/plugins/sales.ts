import { auditSinkOf } from '../audit-trail/audit-writer.js';
import {
  handleCancelSalesDocument,
  handleConvertSalesDocument,
  handleCreateSalesDocument,
  handleDuplicateSalesDocument,
  handleGetSalesDocument,
  handleInvoiceSalesOrder,
  handleListSalesDocuments,
  handleQuoteStatus,
  handleUpdateSalesDocument,
  salesAccessFirst,
} from '../routes/sales/sales.handlers.js';
import {
  cancelSalesDocumentRouteSchema,
  convertSalesDocumentRouteSchema,
  createSalesDocumentRouteSchema,
  duplicateSalesDocumentRouteSchema,
  getSalesDocumentRouteSchema,
  invoiceSalesOrderRouteSchema,
  listSalesDocumentsRouteSchema,
  quoteStatusRouteSchema,
  updateSalesDocumentRouteSchema,
} from '../routes/sales/sales.schemas.js';
import { appBuyerNature } from '../fiscal/origins/buyer-nature.js';
import { liveSaleEmitter } from '../fiscal/origins/sale-emitter.js';
import { postgresSalePricePort } from '../fiscal/origins/sale-price.js';
import { postgresLateChargesReader } from '../fiscal/readiness/late-charges.reader.js';
import { PendingSaleOutputsService, postgresPendingSaleOutputsBackend } from '../inventory/pending-sale-outputs.service.js';
import { PendingSaleReturnsService, postgresPendingSaleReturnsBackend } from '../inventory/pending-sale-returns.service.js';
import { SalesInventoryAdapter } from '../inventory/sales-inventory.adapter.js';
import { posQuotesOverSalesStore } from '../pos/pos-quotes.facade.js';
import { NoopInventoryPort } from '../sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../sales/sales.service.js';
import { UncollectedTaxesService, postgresUncollectedTaxesBackend } from '../sales/uncollected-taxes.service.js';
import { defaultFiscalPreviewService, postgresFiscalPreviewContext } from './fiscal-preview.js';
import { registerPendingSaleOutputsRoutes } from './sales-pending-stock-outputs.js';
import { registerLateChargesRoute } from './sales-late-charges.js';
import { registerUncollectedTaxesRoutes } from './sales-uncollected-taxes.js';

import type { FastifyInstance } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { LedgerReceivablesAdapter } from '../finance/ledger-receivables.adapter.js';
import type { SalePricePort } from '../sales/sale-price.port.js';
import type { CommissionsPort, InventoryPort, ReceivablesPort } from '../sales/sales.ports.js';
import type { SalesLookups, SalesStore } from '../sales/sales.service.js';

export type SalesPluginDependencies = {
  /** Contas a receber da venda (C5: `SalesReceivablesAdapter`; app de teste: porta em memória). Obrigatória. */
  receivables: ReceivablesPort<unknown>;
  /** Comissão automática (C6: `CommissionsService`; app de teste: porta em memória). Obrigatória. */
  commissions: CommissionsPort<unknown>;
  /** Estoque pela venda: sem efeito até a F5 (`NoopInventoryPort`). */
  inventory?: InventoryPort<unknown>;
  /** Sem ele: Postgres (`app.database`, Drizzle, RLS por empresa, numeração A3). App de teste: `inMemorySalesStore()`. */
  store?: SalesStore<unknown>;
  /** Pessoa, item, tabela de preço e vendedor. Sem elas: Postgres. */
  lookups?: SalesLookups;
  /** Sem ela: a trilha da app (`app.auditTrail`). Sem nenhuma, toda escrita responde 503 (falha fechada). */
  audit?: AuditSink;
  /** R27: a conta do preço com os impostos. Sem ela: a do Postgres; com `store` informado (app de teste), nenhuma. */
  price?: SalePricePort<unknown>;
  /** Hoje (AAAA-MM-DD, Brasília). */
  today?: () => string;
};

/**
 * F2-C4: API de vendas — orçamento → venda em 1 clique, pedidos, alçada de desconto e limite de crédito.
 *
 *   GET    /api/sales/documents?kind=&status=&partyId=&salespersonId=&from=&to=&q=&page=&pageSize=   sales: ver
 *   GET    /api/sales/documents/:id            (com `receivables` da venda)                         sales: ver
 *   POST   /api/sales/documents                → 201 (idempotencyKey; venda nasce confirmada)         sales: criar
 *   PATCH  /api/sales/documents/:id                                                                   sales: editar
 *   POST   /api/sales/documents/:id/convert    { to: venda | pedido, idempotencyKey }                 sales: criar
 *   POST   /api/sales/documents/:id/invoice    pedido → venda                                         sales: criar
 *   POST   /api/sales/documents/:id/status     { status: enviado | aprovado | recusado }              sales: editar
 *   POST   /api/sales/documents/:id/cancel     { reason }                                             sales: editar
 *   POST   /api/sales/documents/:id/duplicate  → 201                                                  sales: criar
 *   GET   /api/sales/late-charges               (R27: `sales-late-charges.ts`)                         reports e finance_receivables: ver, empresa inteira
 *   GET e POST /api/sales/uncollected-taxes    (R27: `sales-uncollected-taxes.ts`)                    finance_setup: aprovar
 *   GET e POST /api/sales/pending-stock-outputs (PEND-278: `sales-pending-stock-outputs.ts`)  inventory: aprovar, empresa inteira
 *   GET e POST /api/sales/pending-stock-returns (PEND-328: mesmo arquivo)  inventory: aprovar, empresa inteira
 *
 * Acesso: fragmento `f2-vendas` do inventário de rotas; regras em `sales/sales-access.ts`.
 * Junção: `app.ts` chama `registerSalesRoutes(app, { receivables, commissions })` depois do banco, do
 * controle de acesso e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export async function registerSalesRoutes(app: FastifyInstance, dependencies: SalesPluginDependencies): Promise<void> {
  if (!dependencies?.receivables || !dependencies.commissions) throw new Error('SALES_PORTS_REQUIRED');
  const clock = { now: () => new Date() };
  const price = dependencies.price
    ?? (dependencies.store ? undefined : postgresSalePricePort(app.database, defaultFiscalPreviewService(app, clock), postgresFiscalPreviewContext(app, clock), clock, liveSaleEmitter(() => app.fiscalProviders.router), appBuyerNature(app, clock)) as SalePricePort<unknown>);
  const service = new SalesService<unknown>({
    store: dependencies.store ?? (postgresSalesStore(app.database) as SalesStore<unknown>),
    lookups: dependencies.lookups ?? postgresSalesLookups(app.database),
    receivables: dependencies.receivables,
    commissions: dependencies.commissions,
    inventory: dependencies.inventory ?? new NoopInventoryPort(),
    ...(price ? { price } : {}),
    ...(dependencies.today ? { today: dependencies.today } : {}),
  });
  const routeDependencies = { service, audit: dependencies.audit ?? auditSinkOf(app) };
  // F2-F2: app sem banco (testes, desenvolvimento): os orçamentos do PDV usam o MESMO armazenamento
  // desta API (o padrão do PDV é o Postgres, ligado em `registerPublicPosRoutes`).
  if (dependencies.store && dependencies.lookups && app.hasDecorator('posQuotes')) {
    app.posQuotes = posQuotesOverSalesStore<unknown>(dependencies.store, dependencies.lookups, dependencies.today);
  }

  app.get('/api/sales/documents', { schema: listSalesDocumentsRouteSchema, preValidation: salesAccessFirst('view') },
    async (request) => handleListSalesDocuments(request, routeDependencies));
  app.get('/api/sales/documents/:id', { schema: getSalesDocumentRouteSchema, preValidation: salesAccessFirst('view') },
    async (request) => handleGetSalesDocument(request, routeDependencies));
  app.post('/api/sales/documents', { schema: createSalesDocumentRouteSchema, preValidation: salesAccessFirst('create') },
    async (request, reply) => handleCreateSalesDocument(request, reply, routeDependencies));
  app.patch('/api/sales/documents/:id', { schema: updateSalesDocumentRouteSchema, preValidation: salesAccessFirst('edit') },
    async (request) => handleUpdateSalesDocument(request, routeDependencies));
  app.post('/api/sales/documents/:id/convert', { schema: convertSalesDocumentRouteSchema, preValidation: salesAccessFirst('create') },
    async (request) => handleConvertSalesDocument(request, routeDependencies));
  app.post('/api/sales/documents/:id/invoice', { schema: invoiceSalesOrderRouteSchema, preValidation: salesAccessFirst('create') },
    async (request) => handleInvoiceSalesOrder(request, routeDependencies));
  app.post('/api/sales/documents/:id/status', { schema: quoteStatusRouteSchema, preValidation: salesAccessFirst('edit') },
    async (request) => handleQuoteStatus(request, routeDependencies));
  app.post('/api/sales/documents/:id/cancel', { schema: cancelSalesDocumentRouteSchema, preValidation: salesAccessFirst('edit') },
    async (request) => handleCancelSalesDocument(request, routeDependencies));
  app.post('/api/sales/documents/:id/duplicate', { schema: duplicateSalesDocumentRouteSchema, preValidation: salesAccessFirst('create') },
    async (request, reply) => handleDuplicateSalesDocument(request, reply, routeDependencies));

  // Só com o Postgres e o razão da F3: em memória não há a conta do preço para comparar.
  const ledger = dependencies.receivables as unknown as LedgerReceivablesAdapter<DatabaseTransaction>;
  registerUncollectedTaxesRoutes(app, { audit: routeDependencies.audit, service: price && !dependencies.store && typeof ledger.createTaxSupplement === 'function'
    ? new UncollectedTaxesService<DatabaseTransaction>(postgresUncollectedTaxesBackend(app.database, postgresSalesStore(app.database), ledger), price as SalePricePort<DatabaseTransaction>) as UncollectedTaxesService<unknown>
    : null });
  // PEND-278 e PEND-328: só com o razão do estoque no Postgres.
  const stock = !dependencies.store && dependencies.inventory instanceof SalesInventoryAdapter ? dependencies.inventory as SalesInventoryAdapter<DatabaseTransaction> : null;
  registerPendingSaleOutputsRoutes(app, { audit: routeDependencies.audit,
    service: stock && new PendingSaleOutputsService<DatabaseTransaction>(postgresPendingSaleOutputsBackend(app.database, postgresSalesStore(app.database)), stock) as PendingSaleOutputsService<unknown> | null,
    returns: stock && new PendingSaleReturnsService<DatabaseTransaction>(postgresPendingSaleReturnsBackend(app.database, postgresSalesStore(app.database)), stock) as PendingSaleReturnsService<unknown> | null });
  registerLateChargesRoute(app, dependencies.store ? null : postgresLateChargesReader(app.database));
}
