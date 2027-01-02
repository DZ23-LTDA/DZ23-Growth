import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { catalogKeys } from "@/features/catalog/keys";
import { keepWithinCompany } from "@/features/keep-within-company";
import { ApiError } from "@/lib/http/ApiError";

import { useRefreshFiscalViews } from "../detail/hooks";
import { triggerDownload } from "../download";
import { useFiscalCompanyId } from "../hooks";

import {
  captureReceived,
  createReceivedPayable,
  getManifestPreview,
  getPayableSuggestion,
  getReceivedDownloadLink,
  listCaptureTargets,
  listReceived,
  listReceivedAlerts,
  listReceivedFiles,
  manifestReceived,
  receivedErrorInfo,
  RECEIVED_ALERTS_LIMIT,
  type CreatePayableInput,
  type ManifestInput,
  type ManifestKind,
  type ReceivedErrorInfo,
  type ReceivedListParams,
} from "./api";
import { receivedKeys } from "./keys";
import { confirmProductImport, getProductImportPreview, type ConfirmProductImportInput } from "./product-import";

export function useReceivedList(params: ReceivedListParams, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: receivedKeys.list(companyId, params),
    queryFn: () => listReceived(params),
    placeholderData: keepWithinCompany(companyId),
    retry: false,
    enabled,
  });
}

/**
 * Alertas de prazo que a rotina do servidor gravou (7, 3 e 1 dia antes). Só reforçam o destaque do prazo: se a rota falhar, a
 * lista continua com o prazo da própria nota e a tela não mostra erro. O total de avisos é o `count` do servidor.
 */
export function useReceivedAlerts(enabled: boolean, limit: number = RECEIVED_ALERTS_LIMIT) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: receivedKeys.alerts(companyId, limit),
    queryFn: () => listReceivedAlerts(limit),
    placeholderData: keepWithinCompany(companyId),
    staleTime: 60_000,
    retry: false,
    enabled,
  });
}

/**
 * FIX-O13 (item 4): os estabelecimentos que "Buscar agora" consulta, para quem manifesta (`fiscal_received: editar`) — o
 * comprador não vê as configurações fiscais, e antes a 1ª busca ficava travada (só buscava pelos estabelecimentos das notas).
 */
export function useCaptureTargets(enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: receivedKeys.captureTargets(companyId),
    queryFn: listCaptureTargets,
    staleTime: 60_000,
    retry: false,
    enabled,
  });
}

export interface CaptureSummary {
  received: number;
  inserted: number;
  /** Estabelecimentos que o servidor recusou (a fonte pede para esperar, emissor fora do ar…), com a mensagem dele. */
  failures: ReceivedErrorInfo[];
}

/**
 * "Buscar agora": consulta cada estabelecimento, um de cada vez (o servidor respeita o intervalo mínimo da fonte e nunca
 * manifesta). Se TODOS falharem, é erro; se só alguns, o resumo traz o que entrou e o que o servidor recusou.
 */
export function useCaptureReceived() {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: async (establishmentIds: readonly string[]): Promise<CaptureSummary> => {
      const summary: CaptureSummary = { received: 0, inserted: 0, failures: [] };
      let firstError: unknown = null;
      for (const establishmentId of establishmentIds) {
        try {
          const report = await captureReceived(establishmentId);
          summary.received += report.received;
          summary.inserted += report.inserted;
        } catch (error) {
          firstError ??= error;
          summary.failures.push(receivedErrorInfo(error));
        }
      }
      if (summary.failures.length === establishmentIds.length && firstError !== null) throw firstError;
      return summary;
    },
    onSettled: refresh,
  });
}

/** Prévia da manifestação: sempre nova a cada abertura (`nonce`), nunca reaproveitada do cache. */
export function useManifestPreview(id: string, kind: ManifestKind, nonce: number) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: receivedKeys.preview(companyId, id, kind, nonce),
    queryFn: () => getManifestPreview(id, kind),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function useManifest(id: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: (input: ManifestInput) => manifestReceived(id, input), onSettled: refresh });
}

/** Conta a pagar sugerida: sempre nova a cada abertura (o servidor lê o XML e confere se já foi lançada). */
export function usePayableSuggestion(id: string) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: receivedKeys.suggestion(companyId, id),
    queryFn: () => getPayableSuggestion(id),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function useCreatePayable(id: string) {
  const refresh = useRefreshFiscalViews();
  const client = useQueryClient();
  const companyId = useFiscalCompanyId();
  return useMutation({
    mutationFn: (input: CreatePayableInput) => createReceivedPayable(id, input),
    onSettled: () => {
      refresh();
      // O título novo entra no financeiro: as listas de lá se refazem.
      void client.invalidateQueries({ queryKey: ["finance", companyId] });
    },
  });
}

/** Baixa o XML guardado da nota: acha o arquivo, pede o link assinado de prazo curto ao servidor e dispara o download. */
export function useDownloadReceivedXml() {
  return useMutation({
    mutationFn: async ({ id, accessKey }: { id: string; accessKey: string }) => {
      const files = await listReceivedFiles(id);
      const file = files.find((item) => item.kind === "xml_recebido");
      if (!file) throw new ApiError({ code: "unknown", message: "Esta nota ainda não tem o XML guardado. Tente de novo depois da próxima busca." });
      const link = await getReceivedDownloadLink(id, file.id);
      triggerDownload(link.url, `${accessKey}.xml`);
    },
  });
}

/** Prévia dos produtos da nota: sempre nova a cada abertura (`nonce`); o servidor lê o XML e confere o catálogo. */
export function useProductImportPreview(id: string, nonce: number) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: receivedKeys.productImport(companyId, id, nonce),
    queryFn: () => getProductImportPreview(id),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function useConfirmProductImport(id: string) {
  const refresh = useRefreshFiscalViews();
  const client = useQueryClient();
  const companyId = useFiscalCompanyId();
  return useMutation({
    mutationFn: (input: ConfirmProductImportInput) => confirmProductImport(id, input),
    onSettled: () => {
      refresh();
      // Os produtos novos entram no catálogo: as listas de lá se refazem.
      void client.invalidateQueries({ queryKey: catalogKeys.all(companyId) });
    },
  });
}
