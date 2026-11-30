import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTenant } from "@/hooks/useTenant";
import { fiscalService } from "@/services/fiscal.service";
import type {
  CancelFiscalDocumentInput,
  IssueFiscalDocumentInput,
} from "@/types/fiscal";

function useFiscalKeys() {
  const { tenant } = useTenant();
  const root = ["fiscal", tenant.company.id] as const;
  return {
    root,
    readiness: [...root, "readiness"] as const,
    documents: [...root, "documents"] as const,
  };
}

export function useFiscalReadiness() {
  const keys = useFiscalKeys();
  return useQuery({
    queryKey: keys.readiness,
    queryFn: fiscalService.getReadiness,
    retry: false,
  });
}

export function useFiscalDocuments() {
  const keys = useFiscalKeys();
  return useQuery({
    queryKey: keys.documents,
    queryFn: fiscalService.listDocuments,
    retry: false,
  });
}

export function useIssueFiscalDocument() {
  const keys = useFiscalKeys();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: IssueFiscalDocumentInput) => fiscalService.issueDocument(input),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.documents }),
  });
}

export function useCancelFiscalDocument() {
  const keys = useFiscalKeys();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: CancelFiscalDocumentInput }) =>
      fiscalService.cancelDocument(id, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.documents }),
  });
}

export function useRefreshFiscalDocument() {
  const keys = useFiscalKeys();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fiscalService.refreshDocument,
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.documents }),
  });
}
