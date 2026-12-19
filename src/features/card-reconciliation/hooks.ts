import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useCatalogCompanyId } from "@/features/catalog/hooks";

import { confirmMatches, confirmPreview, getFile, importFile, listFiles, listMatches, type MatchState } from "./api";
import { cardReconKeys } from "./keys";

const useCompanyId = useCatalogCompanyId;

export function useAcquirerFiles(enabled: boolean) {
  const companyId = useCompanyId();
  return useQuery({ queryKey: cardReconKeys.files(companyId), queryFn: listFiles, enabled, retry: false });
}

export function useAcquirerFile(fileId: string | null) {
  const companyId = useCompanyId();
  return useQuery({ queryKey: cardReconKeys.file(companyId, fileId ?? ""), queryFn: () => getFile(fileId as string), enabled: fileId !== null, retry: false });
}

export function useMatches(fileId: string | null, state: MatchState | undefined) {
  const companyId = useCompanyId();
  return useQuery({
    queryKey: cardReconKeys.matches(companyId, fileId ?? "", state ?? "todos"),
    queryFn: () => listMatches({ fileId: fileId as string, ...(state ? { state } : {}) }),
    enabled: fileId !== null,
    retry: false,
  });
}

function useInvalidate() {
  const client = useQueryClient();
  const companyId = useCompanyId();
  return () => client.invalidateQueries({ queryKey: cardReconKeys.all(companyId) });
}

export function useImportFile() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: importFile, onSuccess: invalidate });
}

export function useConfirmPreview() {
  return useMutation({ mutationFn: confirmPreview });
}

export function useConfirmMatches() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: confirmMatches, onSuccess: invalidate });
}
