import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";

import { getFileDownloadLink, getFiscalModels, listDocumentFiles, type FiscalDocumentModel, type FiscalFileKind, type FiscalStatus } from "../api";
import { triggerDownload } from "../download";
import { useFiscalCompanyId } from "../hooks";

import {
  cancelFiscalDocument,
  getCancellationPreview,
  getDocumentCalculation,
  getFiscalDocumentDetail,
  listDocumentDeliveries,
  previewCorrectionLetter,
  refreshFiscalDocument,
  reviewAuthorityValues,
  sendCorrectionLetter,
  sendDocumentEmail,
  type CorrectionChange,
} from "./api";
import { detailKeys } from "./keys";

/** Situações em que o emissor ainda vai responder: a tela reconsulta sozinha (o servidor também reconsulta, em segundo plano). */
const SETTLING: readonly FiscalStatus[] = ["enviando", "processando", "situacao_incerta", "em_contingencia", "cancelamento_pendente"];
export const isSettling = (status: FiscalStatus): boolean => SETTLING.includes(status);

/** Notas que já têm arquivo guardado (XML e PDF saem depois da autorização; o cancelamento mantém os da autorizada). */
export const HAS_FILES: readonly FiscalStatus[] = ["autorizada", "cancelamento_pendente", "cancelada"];

export const DETAIL_POLL_MS = 5_000;

/** O valor só muda depois de `delay` ms sem mudar: a prévia da carta não é pedida a cada tecla. */
export function useDebouncedValue<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    // Junção F5 O8: sem relógio quando nada mudou (na montagem o valor já é o atrasado); o `setState` inútil 300 ms depois
    // chegava no meio da análise de acessibilidade sob carga e gerava aviso de act intermitente na suíte inteira.
    if (Object.is(value, debounced)) return undefined;
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay, debounced]);
  return debounced;
}

export function useFiscalDocumentDetail(id: string, enabled = true) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: detailKeys.document(companyId, id),
    queryFn: () => getFiscalDocumentDetail(id),
    enabled,
    retry: false,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status && isSettling(status) ? DETAIL_POLL_MS : false;
    },
  });
}

/** Arquivos guardados da nota (só para quem vê notas e só quando a nota já tem arquivo). */
export function useDocumentFiles(id: string, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: detailKeys.files(companyId, id), queryFn: () => listDocumentFiles(id), enabled, retry: false });
}

export function useDocumentDeliveries(id: string, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: detailKeys.deliveries(companyId, id), queryFn: () => listDocumentDeliveries(id), enabled, retry: false });
}

/** Prazo do cancelamento na página (leitura; só para quem pode cancelar). */
export function useCancellationDeadline(id: string, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: detailKeys.cancellation(companyId, id), queryFn: () => getCancellationPreview(id), enabled, retry: false, staleTime: 30_000 });
}

/** Prévia do diálogo de cancelamento: sempre nova a cada abertura (`nonce`), nunca reaproveitada do cache. */
export function useCancellationDialogPreview(id: string, nonce: number) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: detailKeys.cancellationDialog(companyId, id, nonce),
    queryFn: () => getCancellationPreview(id),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/**
 * O que a nota deste modelo aceita (carta de correção, cancelamento, PDF…), pelo emissor que atende o modelo NO
 * estabelecimento da nota (ponte por modelo): o servidor diz; o navegador não guarda lista de modelos.
 */
export function useModelActions(model: FiscalDocumentModel, establishmentId: string, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: detailKeys.modelActions(companyId, establishmentId),
    queryFn: () => getFiscalModels(establishmentId),
    select: (models) => models.items.find((item) => item.model === model)?.actions ?? null,
    enabled,
    retry: false,
    staleTime: 60_000,
  });
}

/**
 * F4-E5 (REQ-F4-119): a contingência que o emissor do estabelecimento oferece neste modelo, pela MESMA resposta do catálogo
 * de modelos (`capabilities.contingency`; vazio = não oferece). `null` enquanto o servidor não disse.
 */
export function useModelContingency(model: FiscalDocumentModel, establishmentId: string, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: detailKeys.modelActions(companyId, establishmentId),
    queryFn: () => getFiscalModels(establishmentId),
    select: (models) => {
      const item = models.items.find((entry) => entry.model === model);
      if (!item?.capabilities || !item.issuer) return null;
      return { modelLabel: item.label, modes: item.capabilities.contingency };
    },
    enabled,
    retry: false,
    staleTime: 60_000,
  });
}

/** Impostos por item e totais da nota, do snapshot do cálculo (o servidor lê; nada é calculado aqui). */
export function useDocumentCalculation(id: string, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: detailKeys.calculation(companyId, id), queryFn: () => getDocumentCalculation(id), enabled, retry: false, staleTime: Infinity });
}

/** Prévia da carta para o texto e as correções que a pessoa digitou (o `previewHash` depende deles). */
export function useCorrectionPreview(id: string, input: { text: string; changes: CorrectionChange[] }) {
  const companyId = useFiscalCompanyId();
  const fingerprint = JSON.stringify(input);
  return useQuery({
    queryKey: detailKeys.correctionPreview(companyId, id, fingerprint),
    queryFn: () => previewCorrectionLetter(id, { text: input.text, changes: input.changes }),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: (previous) => previous,
  });
}

/** Refaz a nota, a lista e tudo o que depende dela depois de uma ação. */
export function useRefreshFiscalViews() {
  const companyId = useFiscalCompanyId();
  const client = useQueryClient();
  return useCallback(() => {
    void client.invalidateQueries({ queryKey: ["fiscal", companyId] });
    void client.invalidateQueries({ queryKey: ["fiscal-issue", companyId] });
  }, [client, companyId]);
}

export function useRefreshDocument(id: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: () => refreshFiscalDocument(id), onSettled: refresh });
}

export function useReviewAuthorityValues(id: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: () => reviewAuthorityValues(id), onSettled: refresh });
}

export function useCancelDocument(id: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: { justification: string; previewHash: string; idempotencyKey: string }) => cancelFiscalDocument(id, input),
    onSettled: refresh,
  });
}

export function useSendCorrection(id: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: { text: string; changes?: CorrectionChange[]; previewHash: string; idempotencyKey: string }) => sendCorrectionLetter(id, input),
    onSettled: refresh,
  });
}

export function useSendEmail(id: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: { recipient: "cliente" | "contador"; to?: string; idempotencyKey: string }) => sendDocumentEmail(id, input),
    onSettled: refresh,
  });
}

const EXTENSION: Record<FiscalFileKind, string> = { xml_autorizado: "xml", xml_evento: "xml", xml_recebido: "xml", pdf: "pdf" };

/** Baixa um arquivo guardado da nota: pede ao servidor o link assinado de prazo curto e dispara o download. */
export function useDownloadFile() {
  return useMutation({
    mutationFn: async ({ fileId, kind, name }: { fileId: string; kind: FiscalFileKind; name: string }) => {
      const link = await getFileDownloadLink(fileId);
      triggerDownload(link.url, `${name}${kind === "xml_evento" ? "-evento" : ""}.${EXTENSION[kind]}`);
    },
  });
}
