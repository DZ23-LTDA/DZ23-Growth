import type { OrderListParams, QuotationStatus, ReceiptStatus, XmlEntryInput } from "./api";

/**
 * F5-F1 — chaves do TanStack Query de Compras. Tudo leva o id da empresa na 2ª posição: trocar de empresa nunca mostra o
 * cache da anterior.
 *
 * As prévias (aprovação, recebimento, entrada por XML, devolução) ficam FORA do prefixo `purchases`: confirmar invalida
 * `["purchases", empresa]` para refazer as listas, e uma prévia que se refizesse sozinha mudaria por baixo do que a pessoa
 * está confirmando. `nonce` muda a cada "ver a prévia de novo".
 */
export const purchasesKeys = {
  all: (companyId: string) => ["purchases", companyId] as const,
  orders: (companyId: string, params: OrderListParams) => ["purchases", companyId, "orders", "list", params] as const,
  order: (companyId: string, id: string) => ["purchases", companyId, "orders", "detail", id] as const,
  timeline: (companyId: string, id: string) => ["purchases", companyId, "orders", "timeline", id] as const,
  rule: (companyId: string) => ["purchases", companyId, "approval-rule"] as const,
  quotations: (companyId: string, status: QuotationStatus | undefined, offset = 0) => ["purchases", companyId, "quotations", "list", status ?? "todas", offset] as const,
  quotation: (companyId: string, id: string) => ["purchases", companyId, "quotations", "detail", id] as const,
  comparison: (companyId: string, id: string, version: number) => ["purchases", companyId, "quotations", "comparison", id, version] as const,
  receipts: (companyId: string, status: ReceiptStatus | "sem_nota" | undefined, offset = 0) => ["purchases", companyId, "receipts", "list", status ?? "todos", offset] as const,
  receipt: (companyId: string, id: string) => ["purchases", companyId, "receipts", "detail", id] as const,
  returns: (companyId: string, offset = 0) => ["purchases", companyId, "returns", "list", offset] as const,
  returnDetail: (companyId: string, id: string) => ["purchases", companyId, "returns", "detail", id] as const,
  suppliers: (companyId: string) => ["purchases", companyId, "lookup", "suppliers"] as const,
  products: (companyId: string) => ["purchases", companyId, "lookup", "products"] as const,
  locations: (companyId: string) => ["purchases", companyId, "lookup", "locations"] as const,
  xmlStatus: (companyId: string, receivedDocumentId: string) => ["purchases", companyId, "xml-status", receivedDocumentId] as const,
  /** Notas aptas a dar entrada (filtradas e paginadas pelo servidor): dentro do prefixo, a entrada pelo XML as refaz. */
  receivedNotes: (companyId: string, offset = 0) => ["purchases", companyId, "received-notes", offset] as const,
  // Prévias: fora do prefixo `purchases`.
  orderPreview: (companyId: string, id: string, nonce: number) => ["purchases-preview", companyId, "order", id, nonce] as const,
  receiptPreview: (companyId: string, id: string, version: number, nonce: number) => ["purchases-preview", companyId, "receipt", id, version, nonce] as const,
  xmlPreview: (companyId: string, input: XmlEntryInput, nonce: number) => ["purchases-preview", companyId, "xml", input, nonce] as const,
};
