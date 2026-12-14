/**
 * F5-C2: recebimento de compra (parcial ou total), conferência e entrada no estoque com custo. Consumidores: C3 (entrada
 * por XML cria o recebimento por este serviço), C4 (`ReceiptPayablePort`), C5 (devolve pela linha confirmada:
 * `stockMovementId` é o `purchase_receipt` original) e F1 (telas).
 */
export * from './receipt.types.js';
export * from './receipt.errors.js';
export { PurchaseReceiptService } from './receipt.service.js';
export type { ReceiptListQueryInput } from './receipt.service.js';
export { inMemoryReceiptBackend, postgresReceiptBackend } from './receipt.backend.js';
export type { InMemoryReceiptBackend, ReceiptBackend } from './receipt.backend.js';
export { InMemoryReceiptCatalogReader, InMemoryReceiptRepository, PostgresReceiptCatalogReader, PostgresReceiptRepository } from './receipt.repository.js';
export type { ReceiptCatalogReader, ReceiptRepository } from './receipt.repository.js';
export {
  checkOrderReceiving, computeDivergences, computeReceiptLines, divergenceId, estimateStockEffects, receiptLineProductCents, receiptPreviewHash, shapeStockEffects,
} from './receipt-math.js';
export type { OrderLineState } from './receipt-math.js';
