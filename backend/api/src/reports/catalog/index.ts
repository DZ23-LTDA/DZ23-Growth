import { PURCHASES_METRICS } from './metrics/compras.metrics.js';

import type { MetricDefinition } from '../../../../shared/src/report-metric.types.js';

/*
 * F6-A3 (REQ-F6-024): catálogo de métricas dos relatórios. ARQUIVO DE JUNÇÃO a partir da A3: só o coordenador edita.
 * Cada tarefa que cria métricas (C1–C6, I1, I2) escreve as suas em `catalog/metrics/<dominio>.metrics.ts` e entrega no
 * relatório a linha exata que entra aqui (import + espalhamento na lista). O teste `report-metric-catalog.test.ts`
 * confere que o catálogo inteiro passa em `validateCatalog`.
 */

export const METRIC_CATALOG: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  ...PURCHASES_METRICS,
  // cada tarefa entrega a sua linha, ex.: ...PURCHASES_METRICS,
]);

export type ReportCatalogErrorCode = 'REPORT_METRIC_NOT_FOUND';

export class ReportCatalogError extends Error {
  readonly expose = true;
  readonly statusCode = 404;

  constructor(readonly code: ReportCatalogErrorCode, readonly details: Record<string, unknown> = {}) {
    super('Métrica não encontrada no catálogo. Confira a chave da métrica ou atualize a página.');
    this.name = 'ReportCatalogError';
  }
}

const BY_KEY: ReadonlyMap<string, MetricDefinition> = new Map(METRIC_CATALOG.map((metric) => [metric.key, metric]));

/** A métrica da chave; chave que não existe → `REPORT_METRIC_NOT_FOUND`. */
export function metricByKey(key: string): MetricDefinition {
  const metric = typeof key === 'string' ? BY_KEY.get(key) : undefined;
  if (!metric) throw new ReportCatalogError('REPORT_METRIC_NOT_FOUND', { key: typeof key === 'string' ? key.slice(0, 80) : null });
  return metric;
}
