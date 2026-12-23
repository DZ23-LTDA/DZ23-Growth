import { useQuery } from "@tanstack/react-query";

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

/** Catálogo de métricas (rótulo e unidade dos totais). Quem não o lê (403) segue sem ele: a tela cai nos rótulos das colunas. */
export function useMetricCatalog() {
  const companyId = useReportsCompanyId();
  const signedOut = useSignedOut();
  return useQuery({ queryKey: reportsKeys.metrics(companyId), queryFn: listMetricCatalog, enabled: !signedOut, retry: false, staleTime: 5 * 60_000 });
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
