import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { CatalogService, postgresCatalogBackend } from '../catalog/catalog.service.js';
import { FiscalReferenceService, PostgresFiscalReferenceRepository } from '../fiscal-reference/index.js';
import { shareScreenHandlers } from '../public-api/v1/screen-handlers.js';
import { registerRecordHistoryAccess } from '../routes/audit-trail/record-history-access.js';
import {
  authorizeCatalogItemHistory,
  catalogAccessFirst,
  handleApplyPriceAdjustment,
  handleCreateCatalogCategory,
  handleCreateCatalogItem,
  handleDeleteCatalogCategory,
  handleDeleteCatalogItem,
  handleDuplicateCatalogItem,
  handleGetCatalogItem,
  handleListCatalogCategories,
  handleListCatalogItems,
  handlePreviewPriceAdjustment,
  handleUpdateCatalogCategory,
  handleUpdateCatalogItem,
} from '../routes/catalog/catalog.handlers.js';
import { catalogRouteSchemas, catalogListQuerySchema } from '../routes/catalog/catalog.schemas.js';
import { documentQuery, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { CatalogBackend, CatalogFiscalChecker } from '../catalog/catalog.service.js';
import type { ConfigService } from '../config/config.service.js';
import type { CatalogRouteDependencies } from '../routes/catalog/catalog.handlers.js';

export type CatalogPluginDependencies = {
  /** Repositório + transação. Padrão: Postgres (`app.database`, como dz23_app no escopo da empresa). */
  backend?: CatalogBackend<unknown>;
  /** Tabelas fiscais oficiais (A5). Padrão: Postgres, lendo no escopo do inquilino da sessão. */
  fiscal?: CatalogFiscalChecker;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** Relógio em milissegundos (validade da prévia do reajuste). */
  now?: () => number;
};

/**
 * F2-B4: API do catálogo (produtos, serviços, kits, categorias) e reajuste de preço em lote.
 *
 *   GET|POST           /api/catalog/items                    produtos: ver | criar
 *   GET|PATCH|DELETE   /api/catalog/items/:id                produtos: ver | editar | excluir
 *   POST               /api/catalog/items/:id/duplicate      produtos: criar
 *   GET|POST           /api/catalog/categories               produtos: ver | criar
 *   PATCH|DELETE       /api/catalog/categories/:id           produtos: editar | excluir
 *   POST               /api/catalog/price-adjustments/preview produtos: editar
 *   POST               /api/catalog/price-adjustments         produtos: editar
 *
 * Inventário de acesso: fragmento `f2-catalogo`. Junção: `app.ts` chama
 * `registerCatalogRoutes(app, config)` depois de `registerAccessControl` e de
 * `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export async function registerCatalogRoutes(app: FastifyInstance, config: ConfigService, dependencies: CatalogPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresCatalogBackend(app.database) as CatalogBackend<unknown>);
  const fiscal = dependencies.fiscal ?? new FiscalReferenceService({ repository: new PostgresFiscalReferenceRepository(app.database) });
  const service = new CatalogService<unknown>({
    backend,
    fiscal,
    // A prévia do reajuste é assinada com chave derivada do segredo do servidor (nunca o segredo cru).
    tokenSecret: config.get('JWT_SECRET'),
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const routeDependencies: CatalogRouteDependencies = {
    service,
    backend,
    audit: dependencies.audit ?? auditSinkOf(app),
  };
  shareScreenHandlers(app, { products: routeDependencies });
  const s = catalogRouteSchemas;
  // F2-FIX7: histórico do item (`GET /api/audit/records/catalog_items/:id`) com a regra de quem o vê.
  registerRecordHistoryAccess(app, 'catalog_items', (request, id) => authorizeCatalogItemHistory(request, routeDependencies, id));

  app.get('/api/catalog/items', { schema: { ...s.listItems, ...documentQuery(catalogListQuerySchema) }, preValidation: catalogAccessFirst('view') },
    async (request) => handleListCatalogItems(request, routeDependencies));
  app.post('/api/catalog/items', { schema: s.createItem, preValidation: catalogAccessFirst('create') },
    async (request, reply) => handleCreateCatalogItem(request, reply, routeDependencies));
  app.get('/api/catalog/items/:id', { schema: s.getItem, preValidation: catalogAccessFirst('view') },
    async (request) => handleGetCatalogItem(request, routeDependencies));
  app.patch('/api/catalog/items/:id', { schema: s.updateItem, preValidation: catalogAccessFirst('edit') },
    async (request) => handleUpdateCatalogItem(request, routeDependencies));
  app.delete('/api/catalog/items/:id', { schema: s.deleteItem, preValidation: catalogAccessFirst('delete') },
    async (request, reply) => handleDeleteCatalogItem(request, reply, routeDependencies));
  app.post('/api/catalog/items/:id/duplicate', { schema: s.duplicateItem, preValidation: catalogAccessFirst('create') },
    async (request, reply) => handleDuplicateCatalogItem(request, reply, routeDependencies));

  app.get('/api/catalog/categories', { schema: { ...s.listCategories, ...semFiltros() }, preValidation: catalogAccessFirst('view') },
    async (request) => handleListCatalogCategories(request, routeDependencies));
  app.post('/api/catalog/categories', { schema: s.createCategory, preValidation: catalogAccessFirst('create') },
    async (request, reply) => handleCreateCatalogCategory(request, reply, routeDependencies));
  app.patch('/api/catalog/categories/:id', { schema: s.updateCategory, preValidation: catalogAccessFirst('edit') },
    async (request) => handleUpdateCatalogCategory(request, routeDependencies));
  app.delete('/api/catalog/categories/:id', { schema: s.deleteCategory, preValidation: catalogAccessFirst('delete') },
    async (request, reply) => handleDeleteCatalogCategory(request, reply, routeDependencies));

  app.post('/api/catalog/price-adjustments/preview', { schema: s.previewPriceAdjustment, preValidation: catalogAccessFirst('edit') },
    async (request) => handlePreviewPriceAdjustment(request, routeDependencies));
  app.post('/api/catalog/price-adjustments', { schema: s.applyPriceAdjustment, preValidation: catalogAccessFirst('edit') },
    async (request) => handleApplyPriceAdjustment(request, routeDependencies));
}
