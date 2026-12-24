/** F7-C2 (REQ-F7-035): todas as rotas da API v1, na ordem do contrato. */
import { delegatedRoutesOf } from './spec.js';
import { CONTACT_SPECS, contactRoutes } from './routes/contacts.js';
import { FISCAL_SPECS, fiscalRoutes } from './routes/fiscal-documents.js';
import { INVENTORY_SPECS, inventoryRoutes } from './routes/inventory.js';
import { PRODUCT_SPECS, productRoutes } from './routes/products.js';
import { RECEIVABLE_SPECS, receivableRoutes } from './routes/receivables.js';
import { REPORT_SPECS, reportRoutes } from './routes/reports.js';
import { SALE_SPECS, saleRoutes } from './routes/sales.js';
import { WEBHOOK_SPECS, webhookRoutes } from './routes/webhooks.js';

import type { PublicApiRouteSpec } from './spec.js';
import type { V1Route } from './routes/route.js';
import type { ScreenHandlers } from './screen-handlers.js';

export const PUBLIC_API_V1_SPECS: readonly PublicApiRouteSpec[] = Object.freeze(
  [CONTACT_SPECS, PRODUCT_SPECS, SALE_SPECS, RECEIVABLE_SPECS, INVENTORY_SPECS, FISCAL_SPECS, REPORT_SPECS, WEBHOOK_SPECS].flatMap((group): PublicApiRouteSpec[] => Object.values(group)),
);

/** Entram em `DELEGATED_ROUTES` (`plugins/delegated-auth.ts`). */
export const PUBLIC_API_V1_DELEGATED_ROUTES = Object.freeze(delegatedRoutesOf(PUBLIC_API_V1_SPECS));

export const publicApiV1Routes = (screens: ScreenHandlers): V1Route[] => (
  [contactRoutes, productRoutes, saleRoutes, receivableRoutes, inventoryRoutes, fiscalRoutes, reportRoutes, webhookRoutes].flatMap((routes) => routes(screens))
);
