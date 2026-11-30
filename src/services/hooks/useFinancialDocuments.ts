import { createEntityHooks } from "./createEntityHooks";
import { financialDocumentsService } from "@/services/financialDocuments.service";
import type { FinancialDocument } from "@/stores/financialDocumentsStore";

const hooks = createEntityHooks<FinancialDocument>(
  financialDocumentsService,
  (tenantId) => ["financial-documents", tenantId] as const,
);

export const useFinancialDocuments = hooks.useList;
export const useCreateFinancialDocument = hooks.useCreate;
export const useUpdateFinancialDocument = hooks.useUpdate;
export const useDeleteFinancialDocument = hooks.useRemove;
