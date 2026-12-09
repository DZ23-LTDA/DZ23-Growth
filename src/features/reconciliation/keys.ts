import type { Direction, LineStatus } from "./api";

/**
 * F3-I3 — chaves do React Query da conciliação, sempre com a empresa (trocar de empresa nunca mostra o cache da
 * anterior). Fora de `src/services/queryKeys.ts`, como as outras features da F2/F3.
 */
export const reconciliationKeys = {
  all: (companyId: string) => ["reconciliation", companyId] as const,
  accounts: (companyId: string) => ["reconciliation", companyId, "accounts"] as const,
  categories: (companyId: string) => ["reconciliation", companyId, "categories"] as const,
  lines: (companyId: string, bankAccountId: string, status: LineStatus, page: number) =>
    ["reconciliation", companyId, "lines", bankAccountId, status, page] as const,
  summary: (companyId: string, bankAccountId: string) => ["reconciliation", companyId, "summary", bankAccountId] as const,
  rules: (companyId: string) => ["reconciliation", companyId, "rules"] as const,
  openTitles: (companyId: string, direction: Direction, status: string, q: string) =>
    ["reconciliation", companyId, "open-titles", direction, status, q] as const,
  amountDue: (companyId: string, installmentId: string, payDate: string) => ["reconciliation", companyId, "amount-due", installmentId, payDate] as const,
  transferCandidates: (companyId: string, bankAccountId: string) => ["reconciliation", companyId, "transfer-candidates", bankAccountId] as const,
  imports: (companyId: string, bankAccountId: string) => ["reconciliation", companyId, "imports", bankAccountId] as const,
  pdfBatches: (companyId: string, bankAccountId: string) => ["reconciliation", companyId, "pdf", bankAccountId, "list"] as const,
  pdfBatch: (companyId: string, bankAccountId: string, batchId: string) => ["reconciliation", companyId, "pdf", bankAccountId, "batch", batchId] as const,
};
