import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";

import { useSignedOut } from "@/hooks/useSignedOut";
import { useTenant } from "@/hooks/useTenant";

import {
  getMetricDefinition, getOperationalSummary, listMetricCatalog, listReportLibrary, runLibraryReport,
  type ReportQuery, type SummaryPreset,
} from "./api";
import { reportsKeys } from "./keys";

/**
 * F6-F1 — leituras dos relatórios. Nenhuma tenta de novo sozinha: 403 (sem acesso), 404 (relatório indisponível) e 422 (período)
 * são respostas finais do servidor, e a tela mostra a mensagem dele com a próxima ação.
 */
export function useReportsCompanyId(): string {
  const { tenant } = useTenant();
  return tenant?.company?.id ?? "";
}

/**
 * J2-D19: "Voltar à primeira página" depois do cursor recusado. Só mudar de página reabriria a 1ª guardada (válida por 5 minutos), com o
 * período e o cursor velhos; aqui as leituras daquele relatório ou visão são descartadas e a 1ª página é pedida de novo ao servidor.
 */
export function useForgetReads(): (queryKey: QueryKey) => void {
  const queryClient = useQueryClient();
  return (queryKey) => queryClient.removeQueries({ queryKey });
}

export function useReportLibrary() {
  const companyId = useReportsCompanyId();
  const signedOut = useSignedOut();
  return useQuery({ queryKey: reportsKeys.library(companyId), queryFn: listReportLibrary, enabled: !signedOut, retry: false });
}

export function useReportResult(key: string, query: ReportQuery, enabled: boolean) {
  const companyId = useReportsCompanyId();
  const signedOut = useSignedOut();
  return useQuery({
    queryKey: reportsKeys.result(companyId, key, query),
    queryFn: () => runLibraryReport(key, query),
    enabled: enabled && !signedOut,
    retry: false,
    // Troca de filtro ou de página: os números anteriores ficam na tela (esmaecidos) até os novos chegarem.
    placeholderData: (previous) => previous,
  });
}

/**
 * Catálogo de métricas (rótulo, unidade e selo dos totais). Quem tem "relatórios: ver" lê todas; os demais, só as do perfil. O que não vier,
 * e a falha do pedido, caem na reserva de `metric-fallback.ts`, sem erro na tela. `enabled: false` = quem chama já tem o catálogo.
 */
export function useMetricCatalog(enabled = true) {
  const companyId = useReportsCompanyId();
  const signedOut = useSignedOut();
  return useQuery({ queryKey: reportsKeys.metrics(companyId), queryFn: listMetricCatalog, enabled: enabled && !signedOut, retry: false, staleTime: 5 * 60_000 });
}

export function useMetricDefinition(key: string | null) {
  const companyId = useReportsCompanyId();
  const signedOut = useSignedOut();
  return useQuery({
    queryKey: reportsKeys.metric(companyId, key ?? ""),
    queryFn: () => getMetricDefinition(key ?? ""),
    enabled: key !== null && !signedOut,
    retry: false,
    staleTime: 5 * 60_000,
  });
}

export function useOperationalSummary(preset: SummaryPreset) {
  const companyId = useReportsCompanyId();
  const signedOut = useSignedOut();
  return useQuery({
    queryKey: reportsKeys.summary(companyId, preset),
    queryFn: () => getOperationalSummary({ preset }),
    enabled: !signedOut,
    retry: false,
    placeholderData: (previous) => previous,
  });
}
