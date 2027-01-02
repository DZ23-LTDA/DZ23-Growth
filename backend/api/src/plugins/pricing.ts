import { DEFAULT_BUSINESS_TIME_ZONE, businessToday } from '../../../shared/src/business-date.js';
import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { createTenantContextFromRequest } from '../composition/index.js';
import { postgresOriginDraftDependencies } from '../fiscal/origins/index.js';
import { createPriceTaxGuide, postgresPriceTaxCounts } from '../fiscal/readiness/price-tax-guide.js';
import { PostgresTaxRuleRepository, createTaxRuleResolver } from '../fiscal/tax-rules/index.js';
import { PricingApiService, postgresPricingApiBackend } from '../pricing/pricing-api.service.js';
import {
  handleCreateCommissionRule,
  handleCreatePriceList,
  handleCreateSalesperson,
  handleDeleteCommissionRule,
  handleDeletePriceList,
  handleDeleteSalesperson,
  handleGetCommissionRule,
  handleGetPriceList,
  handleGetSalesRules,
  handleGetPriceTaxGuide,
  handleGetSalesSettings,
  handleGetSalesperson,
  handleListCommissionRules,
  handleListPriceLists,
  handleListSalespeople,
  handleReplacePriceListItems,
  handleUnitPrice,
  handleUpdateCommissionRule,
  handleUpdatePriceList,
  handleUpdateSalesSettings,
  handleUpdateSalesperson,
  pricingAccessFirst,
} from '../routes/pricing/pricing.handlers.js';
import { pricingRouteSchemas } from '../routes/pricing/pricing.schemas.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { postgresFiscalPreviewContext } from './fiscal-preview.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { PricingApiBackend } from '../pricing/pricing-api.service.js';
import type { PricingRouteDependencies } from '../routes/pricing/pricing.handlers.js';

export type PricingPluginDependencies = {
  /** Repositórios + transação. Padrão: Postgres (`app.database`, como dz23_app no escopo da empresa). App de teste: `inMemoryPricingApiBackend()`. */
  backend?: PricingApiBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** Vínculo do vendedor. Padrão: `app.membership` (vínculo da empresa com status `active`). */
  isActiveMember?: (request: FastifyRequest, userId: string) => Promise<boolean>;
  /** Dia fixo (AAAA-MM-DD) para o preço unitário sem `on`, para teste. Padrão: o dia de agora no fuso da EMPRESA (`backend.businessTimeZone`). */
  today?: () => string;
};

function postgresPriceTaxGuide(app: FastifyInstance) {
  const clock = { now: () => new Date() };
  return createPriceTaxGuide({ headOffice: postgresOriginDraftDependencies(app.database, clock).headOffice, profileAt: postgresFiscalPreviewContext(app, clock).profileAt,
    resolve: createTaxRuleResolver({ repository: new PostgresTaxRuleRepository(app.database), clock }).resolve, counts: postgresPriceTaxCounts(app.database), clock });
}

/**
 * F2-C3: API de preços, vendedores, regras de comissão e configurações de venda.
 *
 *   GET|POST           /api/price-lists                 vendas OU produtos: ver | configurações: editar
 *   GET|PATCH|DELETE   /api/price-lists/:id             vendas OU produtos: ver | configurações: editar
 *   PUT                /api/price-lists/:id/items       configurações: editar (lote até 5 000)
 *   GET|POST           /api/salespeople                 vendas OU produtos: ver | configurações: editar
 *   GET|PATCH|DELETE   /api/salespeople/:id             vendas OU produtos: ver | configurações: editar
 *   GET|POST           /api/commission-rules            comissões: ver ("só os seus") | comissões: aprovar
 *   GET|PATCH|DELETE   /api/commission-rules/:id        comissões: ver ("só os seus") | comissões: aprovar
 *   GET                /api/pricing/unit-price          vendas OU produtos: ver
 *   GET|PUT            /api/sales/settings              configurações: editar
 *   GET                /api/sales/settings/price-tax    configurações: editar (R27-C6: exemplo e trava do preço sem imposto)
 *   GET                /api/sales/rules                 vendas: ver (só o que a venda e o PDF usam)
 *
 * Inventário de acesso: fragmento `f2-precos`. Junção: `app.ts` chama `registerPricingRoutes(app)`
 * depois de `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.access`,
 * `app.auditTrail` e `app.membership`).
 */
export async function registerPricingRoutes(app: FastifyInstance, dependencies: PricingPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresPricingApiBackend(app.database) as PricingApiBackend<unknown>);
  const routeDependencies: PricingRouteDependencies = {
    service: new PricingApiService(backend, dependencies.backend ? {} : { priceTaxGuide: postgresPriceTaxGuide(app) }),
    ...(dependencies.backend ? {} : { database: app.database }),
    audit: dependencies.audit ?? auditSinkOf(app),
    isActiveMember: dependencies.isActiveMember ?? (async (request, userId) => {
      const scope = resolveWorkspaceRecordScope(request.membershipContext);
      const membership = await app.membership.getCompanyMembership(createTenantContextFromRequest(request), {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorId: userId,
      });
      return membership?.status === 'active';
    }),
    // FUSO-EMPRESA: o mesmo dia que a venda usa para escolher o preço (`SalesService`).
    today: async (scope) => dependencies.today?.() ?? businessToday(new Date(),
      backend.businessTimeZone ? await backend.businessTimeZone(scope) : DEFAULT_BUSINESS_TIME_ZONE),
  };
  const s = pricingRouteSchemas;
  const a = pricingAccessFirst;
  const d = routeDependencies;

  app.get('/api/price-lists', { schema: s.listPriceLists, preValidation: a.readLists() }, async (request) => handleListPriceLists(request, d));
  app.post('/api/price-lists', { schema: s.createPriceList, preValidation: a.writeLists() }, async (request, reply) => handleCreatePriceList(request, reply, d));
  app.get('/api/price-lists/:id', { schema: s.getPriceList, preValidation: a.readLists() }, async (request) => handleGetPriceList(request, d));
  app.patch('/api/price-lists/:id', { schema: s.updatePriceList, preValidation: a.writeLists() }, async (request) => handleUpdatePriceList(request, d));
  app.delete('/api/price-lists/:id', { schema: s.deletePriceList, preValidation: a.writeLists() }, async (request, reply) => handleDeletePriceList(request, reply, d));
  app.put('/api/price-lists/:id/items', { schema: s.replacePriceListItems, preValidation: a.writeLists() }, async (request) => handleReplacePriceListItems(request, d));

  app.get('/api/salespeople', { schema: s.listSalespeople, preValidation: a.readLists() }, async (request) => handleListSalespeople(request, d));
  app.post('/api/salespeople', { schema: s.createSalesperson, preValidation: a.writeLists() }, async (request, reply) => handleCreateSalesperson(request, reply, d));
  app.get('/api/salespeople/:id', { schema: s.getSalesperson, preValidation: a.readLists() }, async (request) => handleGetSalesperson(request, d));
  app.patch('/api/salespeople/:id', { schema: s.updateSalesperson, preValidation: a.writeLists() }, async (request) => handleUpdateSalesperson(request, d));
  app.delete('/api/salespeople/:id', { schema: s.deleteSalesperson, preValidation: a.writeLists() }, async (request, reply) => handleDeleteSalesperson(request, reply, d));

  app.get('/api/commission-rules', { schema: s.listCommissionRules, preValidation: a.readRules() }, async (request) => handleListCommissionRules(request, d));
  app.post('/api/commission-rules', { schema: s.createCommissionRule, preValidation: a.writeRules() }, async (request, reply) => handleCreateCommissionRule(request, reply, d));
  app.get('/api/commission-rules/:id', { schema: s.getCommissionRule, preValidation: a.readRules() }, async (request) => handleGetCommissionRule(request, d));
  app.patch('/api/commission-rules/:id', { schema: s.updateCommissionRule, preValidation: a.writeRules() }, async (request) => handleUpdateCommissionRule(request, d));
  app.delete('/api/commission-rules/:id', { schema: s.deleteCommissionRule, preValidation: a.writeRules() }, async (request, reply) => handleDeleteCommissionRule(request, reply, d));

  app.get('/api/pricing/unit-price', { schema: s.unitPrice, preValidation: a.readLists() }, async (request) => handleUnitPrice(request, d));
  app.get('/api/sales/settings', { schema: s.getSalesSettings, preValidation: a.settings('workspace:data:read') }, async (request) => handleGetSalesSettings(request, d));
  app.get('/api/sales/rules', { schema: s.getSalesRules, preValidation: a.readSalesRules() }, async (request) => handleGetSalesRules(request, d));
  app.get('/api/sales/settings/price-tax', { schema: s.getPriceTaxGuide, preValidation: a.settings('workspace:data:read') }, async (request) => handleGetPriceTaxGuide(request, d));
  app.put('/api/sales/settings', { schema: s.updateSalesSettings, preValidation: a.settings('workspace:data:write') }, async (request) => handleUpdateSalesSettings(request, d));
}
