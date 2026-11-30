/**
 * Financial documents draft service.
 *
 * Draft CRUD (recibo, nota promissória, confissão de dívida, termo de
 * quitação, contrato de parcelamento) is backed by the generic tenant-scoped
 * workspace-records API (`/api/financial-documents`), same as contacts/tasks.
 *
 * PDF rendering and the handoff to verified Documents + DZ23 Sign live in
 * `financial-document-pdf.service.ts` and the page orchestration. Direct
 * channel delivery remains fail-closed until a provider is configured.
 * Pages must consume the hooks, never the store directly.
 */
import { DataProvider } from "@/services/providers";
import type { FinancialDocument } from "@/stores/financialDocumentsStore";

export const financialDocumentsService = DataProvider.financialDocuments;

export type { FinancialDocument };
