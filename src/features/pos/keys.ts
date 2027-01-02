import type { SaleItemInput } from "./api";
import type { PosSalesReportParams } from "./reports-api";

/**
 * F5-D7 — chaves do TanStack Query do Caixa. Tudo leva o id da empresa na 2ª posição: trocar de empresa nunca mostra o cache
 * da anterior. As prévias (venda, fechamento, cancelamento, pendência) ficam FORA do prefixo `pos`: uma ação que invalida
 * `["pos", empresa]` refaz as listas sem trocar a prévia que a pessoa está conferindo; `nonce` muda a cada "ver de novo".
 */
export const posKeys = {
  all: (companyId: string) => ["pos", companyId] as const,
  terminals: (companyId: string) => ["pos", companyId, "terminals"] as const,
  current: (companyId: string, terminalId: string) => ["pos", companyId, "shift", "current", terminalId] as const,
  shift: (companyId: string, shiftId: string) => ["pos", companyId, "shift", "detail", shiftId] as const,
  history: (companyId: string, shiftId: string) => ["pos", companyId, "shift", "history", shiftId] as const,
  sales: (companyId: string, shiftId: string) => ["pos", companyId, "sales", shiftId] as const,
  receipt: (companyId: string, sourceId: string) => ["pos", companyId, "receipt", sourceId] as const,
  tefConnection: (companyId: string) => ["pos", companyId, "tef", "connection"] as const,
  tefApproved: (companyId: string, shiftId: string) => ["pos", companyId, "tef", "approved", shiftId] as const,
  tefSummary: (companyId: string, shiftId: string) => ["pos", companyId, "tef", "summary", shiftId] as const,
  settings: (companyId: string) => ["pos", companyId, "settings"] as const,
  offlineSales: (companyId: string) => ["pos", companyId, "offline-sales"] as const,
  offlineApprovals: (companyId: string) => ["pos", companyId, "offline-sales", "approvals"] as const,
  offlineUnusual: (companyId: string) => ["pos", companyId, "offline-sales", "unusual"] as const,
  queue: (companyId: string) => ["pos", companyId, "queue"] as const,
  // F5-R1: relatório de vendas do caixa (servidor), por filtros.
  salesReport: (companyId: string, params: PosSalesReportParams) => ["pos", companyId, "reports", "sales", params] as const,
  // Prévias: fora do prefixo `pos`.
  salePreview: (companyId: string, input: { terminalId: string; shiftId: string; items: SaleItemInput[]; discountCents: number; clientId?: string }) =>
    ["pos-preview", companyId, "sale", input] as const,
  closingPreview: (companyId: string, shiftId: string, nonce: number) => ["pos-preview", companyId, "closing", shiftId, nonce] as const,
  cancelPreview: (companyId: string, saleId: string, nonce: number) => ["pos-preview", companyId, "cancel", saleId, nonce] as const,
  resolvePreview: (companyId: string, offlineSaleId: string, nonce: number) => ["pos-preview", companyId, "resolve", offlineSaleId, nonce] as const,
};
