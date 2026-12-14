/**
 * F5-C1: domínio de compras (cotações, pedidos, alçada de aprovação e histórico). Consumidores (C2 recebimento, C5
 * devolução, F1 telas) usam daqui os tipos, os serviços e o backend; o pedido é T6 para o estoque (ADR-0007 §2.9).
 */
export * from './purchases.types.js';
export * from './purchases.errors.js';
export * from './purchases.backend.js';
export { canonicalJson, purchaseFingerprint } from './purchase-fingerprint.js';
export { InMemoryPurchaseReferenceReader, PostgresPurchaseReferenceReader } from './purchase-references.js';
export type { LocationRef, ProductRef, PurchaseReferenceReader, SupplierRef } from './purchase-references.js';
export { computeLineTotalCents, computeOrderTotals, installmentAmounts, normalizePaymentTerms, PPM_TOTAL } from './orders/order-totals.js';
export { canPurchaseOrderTransition, isPurchaseOrderEditable, nextPurchaseOrderStatus } from './orders/order-state.js';
export type { PurchaseOrderAction } from './orders/order-state.js';
export { PurchaseRepositoryConflict } from './orders/order.types.js';
export type { PurchaseOrderListQuery, PurchaseOrderListResult, PurchaseOrderRecord, PurchaseOrderStatusChange } from './orders/order.types.js';
export { PostgresPurchaseOrderRepository } from './orders/order.repository.js';
export type { PurchaseOrderRepository } from './orders/order.repository.js';
export { InMemoryPurchaseOrderRepository } from './orders/in-memory-order.repository.js';
export { PurchaseOrderService, purchaseOrderPreviewHash } from './orders/order.service.js';
export type { PurchaseOrderListQueryInput } from './orders/order.service.js';
export { PurchaseApprovalRuleService, approvalDecision } from './approvals/approval.service.js';
export type { ApprovalDecision } from './approvals/approval.service.js';
export { InMemoryApprovalRuleRepository, PostgresApprovalRuleRepository } from './approvals/approval-rules.repository.js';
export type { ApprovalRuleRepository, ApprovalRuleValues } from './approvals/approval-rules.repository.js';
export { InMemoryPurchaseQuotationRepository, PostgresPurchaseQuotationRepository } from './quotations/quotation.repository.js';
export type { PurchaseQuotationRepository, QuotationRecord } from './quotations/quotation.repository.js';
export { PurchaseQuotationService } from './quotations/quotation.service.js';
export type { QuotationChoiceInput, QuotationProposalInput } from './quotations/quotation.service.js';
