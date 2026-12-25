import type { ReportQuery, SummaryPreset } from "./api";

/**
 * F6-F1 — chaves do TanStack Query dos Relatórios. Tudo leva o id da empresa na 2ª posição: trocar de empresa nunca mostra o
 * cache da anterior (o mesmo cuidado das chaves do Caixa).
 */
export const reportsKeys = {
  all: (companyId: string) => ["reports", companyId] as const,
  library: (companyId: string) => ["reports", companyId, "library"] as const,
  /** Todas as leituras de UM relatório (qualquer período, filtro, página e cursor). */
  results: (companyId: string, key: string) => ["reports", companyId, "result", key] as const,
  result: (companyId: string, key: string, query: ReportQuery) => [...reportsKeys.results(companyId, key), query] as const,
  metrics: (companyId: string) => ["reports", companyId, "metrics"] as const,
  metric: (companyId: string, key: string) => ["reports", companyId, "metric", key] as const,
  summary: (companyId: string, preset: SummaryPreset) => ["reports", companyId, "operational-summary", preset] as const,
};
