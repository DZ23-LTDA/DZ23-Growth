/**
 * F5-E1: ordem de serviço (domínio). `createServiceOrderModule` monta os quatro serviços sobre o mesmo backend
 * (Postgres pelo `postgresServiceOrderBackend(app.database)` ou em memória pelo `inMemoryServiceOrderBackend()`).
 */
import { ServiceOrderAcceptanceService } from './acceptance/acceptance.service.js';
import { ServiceOrderAttachmentService } from './attachments/attachment.service.js';
import { ServiceOrderChecklistService } from './checklist/checklist.service.js';
import { ServiceOrderCore, ServiceOrderService } from './orders/order.service.js';

import type { ServiceOrderDependencies } from './orders/order.service.js';

export * from './service-order.types.js';
export * from './service-order.errors.js';
export { SERVICE_ORDER_TRANSITIONS, assertServiceOrderTransition, canTransition, isEditableStatus, transitionNeedsReason } from './orders/order-state.js';
export { itemTotalCents, orderTotalCents } from './orders/order-totals.js';
export { canonicalServiceOrderJson, normalizeServiceOrderContent, serviceOrderContentSha256, SERVICE_ORDER_CONTENT_HASH_VERSION } from './acceptance/content-hash.js';
export { PostgresServiceOrderRepository, postgresServiceOrderBackend } from './orders/order.repository.js';
export type { OrderRow, OrderVisibility, ServiceOrderBackend, ServiceOrderRepository } from './orders/order.repository.js';
export { InMemoryServiceOrderRepository, inMemoryServiceOrderBackend } from './orders/in-memory-order.repository.js';
export type { InMemoryServiceOrderBackend, InMemoryServiceOrderTx } from './orders/in-memory-order.repository.js';
export { ServiceOrderAcceptanceService, ServiceOrderAttachmentService, ServiceOrderChecklistService, ServiceOrderCore, ServiceOrderService };
export type { ServiceOrderDependencies };
export { serviceOrderObjectKey } from './attachments/attachment.service.js';
export { assertPhoto, assertSignaturePng, detectImageType } from './attachments/image-content.js';

export interface ServiceOrderModule<Tx> {
  orders: ServiceOrderService<Tx>;
  checklist: ServiceOrderChecklistService<Tx>;
  attachments: ServiceOrderAttachmentService<Tx>;
  acceptance: ServiceOrderAcceptanceService<Tx>;
}

export function createServiceOrderModule<Tx>(deps: ServiceOrderDependencies<Tx>): ServiceOrderModule<Tx> {
  const core = new ServiceOrderCore(deps);
  const orders = new ServiceOrderService(core);
  const attachments = new ServiceOrderAttachmentService(core);
  return { orders, checklist: new ServiceOrderChecklistService(core), attachments, acceptance: new ServiceOrderAcceptanceService(core, orders, attachments) };
}
