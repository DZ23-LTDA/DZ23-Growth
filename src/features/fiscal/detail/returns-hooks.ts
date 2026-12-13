import { useMutation, useQuery } from "@tanstack/react-query";

import { useFiscalCompanyId } from "../hooks";

import { useRefreshFiscalViews } from "./hooks";
import {
  getRelatedReturns,
  issueComplementary,
  issueReturn,
  previewComplementary,
  previewReturn,
  type ComplementaryInput,
  type ReturnLine,
} from "./returns-api";

/**
 * F4-E4 — chaves sob `["fiscal", empresa, "detail", id]`: invalidar a nota (ou `["fiscal"]`) refaz as devoluções junto, e a
 * troca de empresa nunca mostra o cache da anterior.
 */
export const returnKeys = {
  related: (companyId: string, id: string) => ["fiscal", companyId, "detail", id, "returns"] as const,
  returnPreview: (companyId: string, id: string, fingerprint: string) => ["fiscal", companyId, "detail", id, "return-preview", fingerprint] as const,
  complementaryPreview: (companyId: string, id: string, fingerprint: string) => ["fiscal", companyId, "detail", id, "complementary-preview", fingerprint] as const,
};

/** Devoluções e complementares da nota e o saldo por item (o servidor soma; a tela só mostra). */
export function useRelatedReturns(id: string, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: returnKeys.related(companyId, id), queryFn: () => getRelatedReturns(id), enabled, retry: false });
}

const PREVIEW_OPTIONS = { retry: false, staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

/** Prévia da devolução para as quantidades escolhidas (o `previewHash` depende delas); sem linha, nada é pedido. */
export function useReturnPreview(id: string, lines: ReturnLine[]) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: returnKeys.returnPreview(companyId, id, JSON.stringify(lines)),
    queryFn: () => previewReturn(id, lines),
    enabled: lines.length > 0,
    placeholderData: (previous) => previous,
    ...PREVIEW_OPTIONS,
  });
}

export function useComplementaryPreview(id: string, input: ComplementaryInput | null) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: returnKeys.complementaryPreview(companyId, id, JSON.stringify(input)),
    queryFn: () => previewComplementary(id, input!),
    enabled: input !== null,
    ...PREVIEW_OPTIONS,
  });
}

export function useIssueReturn(id: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: { lines: ReturnLine[]; previewHash: string; idempotencyKey: string }) => issueReturn(id, input),
    onSettled: refresh,
  });
}

export function useIssueComplementary(id: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: ComplementaryInput & { previewHash: string; idempotencyKey: string }) => issueComplementary(id, input),
    onSettled: refresh,
  });
}
