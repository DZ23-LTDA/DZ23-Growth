import { PosFinanceLedgerService } from '../finance/pos-finance-ledger.service.js';
import { appBuyerNature } from '../fiscal/origins/buyer-nature.js';
import { liveSaleEmitter } from '../fiscal/origins/sale-emitter.js';
import { postgresSalePricePort } from '../fiscal/origins/sale-price.js';
import { PosRepository } from '../pos/index.js';
import { createPostgresPosQuotesFacade } from '../pos/pos-quotes.facade.js';
import { createPostgresPosSalesBridge } from '../pos/pos-sales.bridge.js';
import { InventoryStockService } from '../inventory/index.js';
import { handleCreateInventoryMovement, handleListInventoryMovements } from '../routes/inventory/index.js';
import {
  handleCancelSale,
  handleCloseRegister,
  handleCreateCashMovement,
  handleFinalizeSale,
  handleGetCurrentRegister,
  handleGetIntegrationOutboxStatus,
  handleListCashMovements,
  handleListSales,
  handleOpenRegister,
  handleReopenRegister,
  handleGetPosAdvanced,
  handleCreateSuspended,
  handleResumeSuspended,
  handleDeleteAdvanced,
  handleCreateQuote,
  handleUpdateQuote,
  handleDeleteQuote,
  handleCreateReturn,
  handleCreateCommissionRule,
  handleDeleteCommissionRule,
  handleCreateCommission,
  handlePayCommission,
  handleCreateOperator,
  handleVerifyOperator,
  handleCreateAudit,
} from '../routes/pos/index.js';
import { defaultFiscalPreviewService, postgresFiscalPreviewContext } from './fiscal-preview.js';

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { PosQuotesFacade } from '../pos/pos-quotes.facade.js';
import type { PosSalesBridge } from '../pos/pos-sales.bridge.js';
import { unitScopedPolicy, unitScopedRouteOptions } from './public-workspace-records.js';

declare module 'fastify' {
  interface FastifyInstance {
    pos: PosRepository;
    inventoryStock: InventoryStockService;
    /** F2-F1: venda do PDV → domínio de vendas (documento `pdv`) e comissão da C6. */
    posSales: PosSalesBridge<unknown>;
    /** F2-F2: orçamentos do PDV = documentos de venda `orcamento` origem `pdv` (fachada do domínio). */
    posQuotes: PosQuotesFacade<unknown>;
  }
}

export type PosPluginDependencies = {
  /** Ponte do PDV para o domínio de vendas. Padrão: Postgres (`createPostgresPosSalesBridge`). */
  sales?: PosSalesBridge<unknown>;
  /** Orçamentos do PDV no domínio de vendas. Padrão: Postgres (`createPostgresPosQuotesFacade`). */
  quotes?: PosQuotesFacade<unknown>;
};

export async function registerPublicPosRoutes(
  app: FastifyInstance,
  config: ConfigService,
  dependencies: PosPluginDependencies = {},
): Promise<void> {
  const clock = { now: () => new Date() };
  app.decorate('pos', new PosRepository(app.database));
  app.decorate('posSales', dependencies.sales ?? createPostgresPosSalesBridge(app.database, {
    // R27: a conta única do preço, a mesma da tela de Vendas, e o acerto dos títulos quando ela só ficou pronta depois.
    price: postgresSalePricePort(app.database, defaultFiscalPreviewService(app, clock), postgresFiscalPreviewContext(app, clock), clock, liveSaleEmitter(() => app.fiscalProviders.router), appBuyerNature(app, clock)),
    finance: new PosFinanceLedgerService<DatabaseTransaction>(),
  }));
  app.decorate('posQuotes', dependencies.quotes ?? (createPostgresPosQuotesFacade(app.database) as unknown as PosQuotesFacade<unknown>));
  app.decorate('inventoryStock', new InventoryStockService(app.database));

  for (const policy of [
    unitScopedPolicy('GET', '/api/pos/register/current', 'workspace:data:read'),
    unitScopedPolicy('POST', '/api/pos/registers/open', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/registers/:id/close', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/registers/:id/reopen', 'workspace:data:write'),
    unitScopedPolicy('GET', '/api/pos/sales', 'workspace:data:read'),
    unitScopedPolicy('POST', '/api/pos/sales/finalize', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/sales/:id/cancel', 'workspace:data:write'),
    unitScopedPolicy('GET', '/api/pos/cash-movements', 'workspace:data:read'),
    unitScopedPolicy('POST', '/api/pos/cash-movements', 'workspace:data:write'),
    unitScopedPolicy('GET', '/api/pos/integration-outbox/status', 'workspace:data:read'),
    unitScopedPolicy('GET', '/api/pos/advanced', 'workspace:data:read'),
    unitScopedPolicy('POST', '/api/pos/advanced/suspended', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/advanced/suspended/:id/resume', 'workspace:data:write'),
    unitScopedPolicy('DELETE', '/api/pos/advanced/suspended/:id', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/advanced/quotes', 'workspace:data:write'),
    unitScopedPolicy('PATCH', '/api/pos/advanced/quotes/:id', 'workspace:data:write'),
    unitScopedPolicy('DELETE', '/api/pos/advanced/quotes/:id', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/advanced/returns', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/advanced/commission-rules', 'workspace:data:write'),
    unitScopedPolicy('DELETE', '/api/pos/advanced/commission-rules/:id', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/advanced/commissions', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/advanced/commissions/:id/pay', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/advanced/operators', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/advanced/operators/verify', 'workspace:data:write'),
    unitScopedPolicy('DELETE', '/api/pos/advanced/operators/:id', 'workspace:data:write'),
    unitScopedPolicy('POST', '/api/pos/advanced/audit', 'workspace:data:write'),
    unitScopedPolicy('GET', '/api/inventory/movements', 'workspace:data:read'),
    unitScopedPolicy('HEAD', '/api/inventory/movements', 'workspace:data:read'),
    unitScopedPolicy('POST', '/api/inventory/movements', 'workspace:data:write'),
  ]) app.routePolicyRegistry.register(policy);

  const pinVerificationOptions = { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } };

  app.get('/api/pos/register/current', unitScopedRouteOptions(app, 'GET', '/api/pos/register/current'), async (request) => handleGetCurrentRegister(request, app));
  app.post('/api/pos/registers/open', unitScopedRouteOptions(app, 'POST', '/api/pos/registers/open', config), async (request) => handleOpenRegister(request, app));
  app.post('/api/pos/registers/:id/close', unitScopedRouteOptions(app, 'POST', '/api/pos/registers/:id/close', config), async (request) => handleCloseRegister(request, app));
  app.post('/api/pos/registers/:id/reopen', unitScopedRouteOptions(app, 'POST', '/api/pos/registers/:id/reopen', config), async (request) => handleReopenRegister(request, app));
  app.get('/api/pos/sales', unitScopedRouteOptions(app, 'GET', '/api/pos/sales'), async (request) => handleListSales(request, app));
  app.post('/api/pos/sales/finalize', unitScopedRouteOptions(app, 'POST', '/api/pos/sales/finalize', config), async (request) => handleFinalizeSale(request, app));
  app.post('/api/pos/sales/:id/cancel', unitScopedRouteOptions(app, 'POST', '/api/pos/sales/:id/cancel', config), async (request) => handleCancelSale(request, app));
  app.get('/api/pos/cash-movements', unitScopedRouteOptions(app, 'GET', '/api/pos/cash-movements'), async (request) => handleListCashMovements(request, app));
  app.post('/api/pos/cash-movements', unitScopedRouteOptions(app, 'POST', '/api/pos/cash-movements', config), async (request) => handleCreateCashMovement(request, app));
  app.get('/api/pos/integration-outbox/status', unitScopedRouteOptions(app, 'GET', '/api/pos/integration-outbox/status'), async (request) => handleGetIntegrationOutboxStatus(request, app));
  app.get('/api/inventory/movements', unitScopedRouteOptions(app, 'GET', '/api/inventory/movements'), async (request) => handleListInventoryMovements(request, app));
  app.post('/api/inventory/movements', unitScopedRouteOptions(app, 'POST', '/api/inventory/movements', config), async (request) => handleCreateInventoryMovement(request, app));
  app.get('/api/pos/advanced', unitScopedRouteOptions(app, 'GET', '/api/pos/advanced'), async (request) => handleGetPosAdvanced(request, app));
  app.post('/api/pos/advanced/suspended', unitScopedRouteOptions(app, 'POST', '/api/pos/advanced/suspended', config), async (request) => handleCreateSuspended(request, app));
  app.post('/api/pos/advanced/suspended/:id/resume', unitScopedRouteOptions(app, 'POST', '/api/pos/advanced/suspended/:id/resume', config), async (request) => handleResumeSuspended(request, app));
  app.delete('/api/pos/advanced/suspended/:id', unitScopedRouteOptions(app, 'DELETE', '/api/pos/advanced/suspended/:id', config), async (request) => handleDeleteAdvanced(request, app, 'pos-suspended-sales'));
  app.post('/api/pos/advanced/quotes', unitScopedRouteOptions(app, 'POST', '/api/pos/advanced/quotes', config), async (request) => handleCreateQuote(request, app));
  app.patch('/api/pos/advanced/quotes/:id', unitScopedRouteOptions(app, 'PATCH', '/api/pos/advanced/quotes/:id', config), async (request) => handleUpdateQuote(request, app));
  app.delete('/api/pos/advanced/quotes/:id', unitScopedRouteOptions(app, 'DELETE', '/api/pos/advanced/quotes/:id', config), async (request) => handleDeleteQuote(request, app));
  app.post('/api/pos/advanced/returns', unitScopedRouteOptions(app, 'POST', '/api/pos/advanced/returns', config), async (request) => handleCreateReturn(request, app));
  app.post('/api/pos/advanced/commission-rules', unitScopedRouteOptions(app, 'POST', '/api/pos/advanced/commission-rules', config), async (request) => handleCreateCommissionRule(request, app));
  app.delete('/api/pos/advanced/commission-rules/:id', unitScopedRouteOptions(app, 'DELETE', '/api/pos/advanced/commission-rules/:id', config), async (request) => handleDeleteCommissionRule(request, app));
  app.post('/api/pos/advanced/commissions', unitScopedRouteOptions(app, 'POST', '/api/pos/advanced/commissions', config), async (request) => handleCreateCommission(request, app));
  app.post('/api/pos/advanced/commissions/:id/pay', unitScopedRouteOptions(app, 'POST', '/api/pos/advanced/commissions/:id/pay', config), async (request) => handlePayCommission(request, app));
  app.post('/api/pos/advanced/operators', unitScopedRouteOptions(app, 'POST', '/api/pos/advanced/operators', config), async (request) => handleCreateOperator(request, app));
  app.post('/api/pos/advanced/operators/verify', { ...unitScopedRouteOptions(app, 'POST', '/api/pos/advanced/operators/verify', config), config: pinVerificationOptions.config }, async (request) => handleVerifyOperator(request, app));
  app.delete('/api/pos/advanced/operators/:id', unitScopedRouteOptions(app, 'DELETE', '/api/pos/advanced/operators/:id', config), async (request) => handleDeleteAdvanced(request, app, 'pos-operators'));
  app.post('/api/pos/advanced/audit', unitScopedRouteOptions(app, 'POST', '/api/pos/advanced/audit', config), async (request) => handleCreateAudit(request, app));
}
