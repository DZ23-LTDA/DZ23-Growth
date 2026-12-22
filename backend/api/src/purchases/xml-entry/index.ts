/**
 * F5-C3: entrada de compra pelo XML da nota recebida (uma entrada por nota). Consumidores: F1 (telas: prévia, conferência e
 * vínculo dos itens, confirmação) e C4 (a conta a pagar do recebimento de origem `xml` — a C3 só reaproveita a conta que a
 * nota já tem; a C4 cria pela `ReceiptPayablePort` e usa a entrada `vinculo_recebimento` reservada).
 */
export * from './xml-entry.errors.js';
export { MAX_XML_ITEMS, purchaseUnitOf, readNfeItems, xmlMoneyCents } from './xml-items.js';
export type { XmlDocumentFacts, XmlHeader, XmlItem, XmlLot, XmlReadResult } from './xml-items.js';
export { DEFAULT_FACTOR4, linkKey, orderLineFor, skuKey, suggestMatch } from './item-matching.js';
export type { MatchCandidates, MatchOrderLine, MatchReason, MatchSuggestion, SavedLink } from './item-matching.js';
export { buildXmlLines, xmlItemCosts, xmlItemCredits, xmlLineId, xmlPreviewHash, xmlReceiptId } from './xml-entry-lines.js';
export type { XmlCostItem, XmlEntryLine, XmlLineChoice, XmlPreviewHashInput } from './xml-entry-lines.js';
export {
  InMemoryReceivedDocuments, MAX_RECEIVED_XML_BYTES, PostgresReceivedDocumentReader, sha256Hex, storageXmlStore, verifiedXml,
} from './received-document.reader.js';
export type { ReceivedDocumentReader, ReceivedDocumentSnapshot, ReceivedEnvironment, ReceivedXmlFile, ReceivedXmlStore } from './received-document.reader.js';
export {
  InMemoryXmlEntryRepository, PostgresXmlEntryRepository, XML_ENTRY_KINDS, XmlEntryConflict, asXmlEntryConflict,
} from './xml-entry.repository.js';
export type { CatalogMatchRows, SupplierByDocument, XmlEntryInsert, XmlEntryKind, XmlEntryRecord, XmlEntryRepository } from './xml-entry.repository.js';
export { PurchaseXmlEntryService } from './xml-entry.service.js';
export type {
  XmlEntryBackend, XmlEntryChoiceInput, XmlEntryConfirmInput, XmlEntryConfirmResult, XmlEntryPreview, XmlEntryPreviewInput, XmlEntryPreviewLine, XmlEntryStatus,
} from './xml-entry.service.js';
export { inMemoryXmlEntryBackend, postgresXmlEntryBackend } from './xml-entry.backend.js';
