import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { useCatalogCompanyId } from "@/features/catalog/hooks";

import {
  getIssuedDocument,
  issueFromOrigin,
  listOriginDocuments,
  originKey,
  previewIssue,
  type IssueDocumentType,
  type IssueInput,
  type IssueOrigin,
  type IssueStatus,
  type IssuedDocument,
} from "./api";
import { issueKeys } from "./keys";

/** Situações em que a nota ainda vai mudar (o acompanhamento consulta de novo). */
const PENDING: ReadonlySet<IssueStatus> = new Set<IssueStatus>(["rascunho", "enviando", "processando", "situacao_incerta", "em_contingencia", "cancelamento_pendente"]);
export const isPendingIssueStatus = (status: IssueStatus): boolean => PENDING.has(status);

/** Notas da operação (todas as tentativas e as vivas). Só quem vê notas fiscais consulta. */
export function useOriginDocuments(origin: IssueOrigin, enabled: boolean) {
  const companyId = useCatalogCompanyId();
  return useQuery({ queryKey: issueKeys.origin(companyId, originKey(origin)), queryFn: () => listOriginDocuments(origin), enabled, retry: false });
}

/**
 * Prévia do servidor. É uma leitura (nada é gravado), mas vai por POST: por isso nunca é refeita sozinha — só quando a
 * pessoa pede (`nonce` novo) — e a chave de cache some assim que a tela fecha.
 */
export function usePreviewIssue(origin: IssueOrigin, type: IssueDocumentType, nonce: number) {
  const companyId = useCatalogCompanyId();
  return useQuery({
    queryKey: issueKeys.preview(companyId, origin, type, nonce),
    queryFn: () => previewIssue(origin, { type }),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** Refaz a lista de notas da operação (e a lista geral de notas fiscais, que tem chaves próprias sob "fiscal"). */
export function useRefreshOriginDocuments(origin: IssueOrigin) {
  const companyId = useCatalogCompanyId();
  const client = useQueryClient();
  const key = originKey(origin);
  return useCallback(() => {
    void client.invalidateQueries({ queryKey: issueKeys.origin(companyId, key) });
    void client.invalidateQueries({ queryKey: ["fiscal"] });
  }, [client, companyId, key]);
}

export function useIssueFromOrigin(origin: IssueOrigin) {
  const refresh = useRefreshOriginDocuments(origin);
  return useMutation({ mutationFn: (input: IssueInput) => issueFromOrigin(origin, input), onSuccess: refresh, onError: refresh });
}

/**
 * Acompanha a nota emitida: consulta a cada 2 s enquanto ela muda; passados 60 s (`slow`) continua, mais devagar
 * (10 s), até a nota chegar a uma situação final ou a tela fechar.
 */
export function useIssuedDocument(id: string, initial: IssuedDocument, slow: boolean) {
  const companyId = useCatalogCompanyId();
  return useQuery({
    queryKey: issueKeys.document(companyId, id),
    queryFn: () => getIssuedDocument(id),
    initialData: initial,
    enabled: isPendingIssueStatus(initial.status),
    refetchOnMount: false,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (!status || !isPendingIssueStatus(status)) return false;
      return slow ? 10_000 : 2_000;
    },
  });
}
