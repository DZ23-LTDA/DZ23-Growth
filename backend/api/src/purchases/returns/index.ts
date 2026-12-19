/**
 * F5-C5: devolução de compra pelo custo da entrada (ADR-0007 §2.5 (3)), com abatimento no título ou crédito do fornecedor
 * (porta financeira sobre a F3) e a pendência da NF-e de devolução de compra (fase futura).
 */
export { PURCHASE_RETURN_ERROR_CODES, PURCHASE_RETURN_ERRORS, PurchaseReturnError } from './return.errors.js';
export type { PurchaseReturnErrorCode } from './return.errors.js';
export {
  PURCHASE_RETURN_FINANCE_OUTCOMES, PURCHASE_RETURN_FISCAL_NOTE_MESSAGE, PURCHASE_RETURN_FISCAL_NOTE_PENDING, PURCHASE_RETURN_STATUSES,
} from './return.types.js';
export type {
  PurchaseReturn, PurchaseReturnConfirmInput, PurchaseReturnConfirmResult, PurchaseReturnFinanceInput, PurchaseReturnFinanceOutcome, PurchaseReturnFinancePort,
  PurchaseReturnFinanceResult, PurchaseReturnFiscalNote, PurchaseReturnLine, PurchaseReturnLineInput, PurchaseReturnPreview, PurchaseReturnPreviewInput,
  PurchaseReturnPreviewLine, PurchaseReturnRecord, PurchaseReturnStatus,
} from './return.types.js';
export { InMemoryPurchaseReturnRepository, PostgresPurchaseReturnRepository } from './return.repository.js';
export type { PurchaseReturnConfirmChange, PurchaseReturnRepository } from './return.repository.js';
export { inMemoryPurchaseReturnBackend, postgresPurchaseReturnBackend } from './return.backend.js';
export type { InMemoryPurchaseReturnBackend, PurchaseReturnBackend } from './return.backend.js';
export { FinancePurchaseReturnAdapter, PURCHASE_RETURN_CREDIT_KEY_PREFIX, PURCHASE_RETURN_FINANCE_ID_INFO, postgresPurchaseReturnFinance } from './return.finance.js';
export type { PurchaseReturnFinanceDeps } from './return.finance.js';
export { PURCHASE_RETURN_ID_INFO, PURCHASE_RETURN_LINE_ID_INFO, PurchaseReturnService, purchaseReturnPreviewHash } from './return.service.js';
export type { PurchaseReturnListQueryInput } from './return.service.js';
