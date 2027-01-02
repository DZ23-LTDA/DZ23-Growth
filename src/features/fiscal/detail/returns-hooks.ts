import { useMutation, useQuery } from "@tanstack/react-query";

import { useFiscalCompanyId } from "../hooks";

import { useRefreshFiscalViews } from "./hooks";
import {
  cancelHeldReturn,
  getRelatedReturns,
  issueComplementary,
  issueHeldReturn,
  issueReturn,
  previewComplementary,
  previewHeldReturn,
  previewReturn,
  type ComplementaryInput,
  type ReturnInput,
  type ReturnLine,
} from "./returns-api";

/**
 * F4-E4 — chaves sob `["fiscal", empresa, "detail", id]`: invalidar a nota (ou `["fiscal"]`) refaz as devoluções junto, e a
 * troca de empresa nunca mostra o cache da anterior.
 */
export const returnKeys = {
  related: (companyId: string, id: string) => ["fiscal", companyId, "detail", id, "returns"] as const,
  returnPreview: (companyId: string, id: string, fingerprint: string) => ["fiscal", companyId, "detail", id, "return-preview", fingerprint] as const,
  heldPreview: (companyId: string, id: string, requestId: string) => ["fiscal", companyId, "detail", id, "held-return-preview", requestId] as const,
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
    mutationFn: (input: ReturnInput) => issueReturn(id, input),
    onSettled: refresh,
  });
}

/** R27: a nota de uma devolução guardada, com a conta de agora. */
export function useHeldReturnPreview(id: string, requestId: string) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: returnKeys.heldPreview(companyId, id, requestId), queryFn: () => previewHeldReturn(requestId), ...PREVIEW_OPTIONS });
}

export function useIssueHeldReturn(requestId: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: (input: { previewHash: string; idempotencyKey: string }) => issueHeldReturn(requestId, input), onSettled: refresh });
}

export function useCancelHeldReturn(requestId: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: (reason: string) => cancelHeldReturn(requestId, reason), onSettled: refresh });
}

export function useIssueComplementary(id: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: ComplementaryInput & { previewHash: string; idempotencyKey: string }) => issueComplementary(id, input),
    onSettled: refresh,
  });
}
