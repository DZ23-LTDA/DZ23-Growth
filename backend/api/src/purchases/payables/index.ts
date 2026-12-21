/**
 * F5-C4: conta a pagar do recebimento (uma por recebimento, uma por nota; origem `compra` sem nota, `nota_recebida` com nota),
 * vínculo da nota que chega depois de um recebimento manual, último custo de compra e alerta de alta. Ligada à C2/C3 pela
 * `ReceiptPayablePort` (junção do `app.ts`); a C5 (devolução) lê a conta do recebimento em `purchase_receipts.payable_document_id`.
 */
export { PURCHASE_PAYABLE_ERROR_CODES, PURCHASE_PAYABLE_ERRORS, PurchasePayableError } from './payable.errors.js';
export type { PurchasePayableErrorCode } from './payable.errors.js';
export { addDays, costRoseMoreThanTenPercent, increaseBp, payableInstallments, percentText, termsFor, unitCostsByProduct } from './payable-terms.js';
export type { PayableInstallment, ProductPurchaseCost } from './payable-terms.js';
export {
  InMemoryPayableNoteStore, InMemoryPurchasePayableRepository, PostgresPayableNoteStore, PostgresPurchasePayableRepository,
} from './payable.repository.js';
export type { LastPurchase, PayableNote, PayableNoteStore, PurchaseCostAlertRow, PurchasePayableRepository } from './payable.repository.js';
export { PURCHASE_PAYABLE_KEY_PREFIX, ReceiptPayableService, noteNumberOf } from './receipt-payable.service.js';
export type { EnsuredPayable, ReceiptPayableBackend } from './receipt-payable.service.js';
export { PurchaseCostUpdateService, costAlertMessage } from './cost-update.service.js';
export type { CostUpdateResult } from './cost-update.service.js';
export { ReceiptNoteLinkService } from './receipt-note-link.service.js';
export type { ReceiptNoteDismissResult, ReceiptNoteLinkBackend, ReceiptNoteLinkResult } from './receipt-note-link.service.js';
export { PurchaseCostQueryService } from './purchase-costs.query.js';
export type { CostAlertView, ProductPurchaseCostView, PurchaseCostQueryBackend } from './purchase-costs.query.js';
export { PurchaseReceiptEffects, inMemoryPayablesBackend, postgresPayablesBackend, postgresPurchaseReceiptEffects, purchaseReceiptEffects } from './payables.backend.js';
export {
  InMemoryOpenManualReceiptStore, NOTE_ENTERED_BY_XML_DB_MESSAGE, OPEN_MANUAL_RECEIPT_DB_MESSAGE, OPEN_MANUAL_RECEIPT_WINDOW_DAYS, OPEN_NOTE_PAYABLE_DB_MESSAGE,
  PostgresOpenManualReceiptStore, isNoteEnteredByXmlDbError, isOpenManualReceiptDbError, isOpenNotePayableDbError,
} from './open-manual-receipts.js';
export type {
  EnteredNote, EnteredNotesInput, InMemoryOpenManualReceiptSources, OpenManualReceipt, OpenManualReceiptStore, OpenNotePayable,
} from './open-manual-receipts.js';
