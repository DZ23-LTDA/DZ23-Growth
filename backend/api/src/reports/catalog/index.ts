import { CMV_METRICS } from './metrics/cmv.metrics.js';
import { PURCHASES_METRICS } from './metrics/compras.metrics.js';
import { CONSTRUTOR_METRICS } from './metrics/construtor.metrics.js';
import { CONTRACTS_METRICS } from './metrics/contratos.metrics.js';
import { INVENTORY_METRICS } from './metrics/estoque.metrics.js';
import { FINANCE_METRICS } from './metrics/financeiro.metrics.js';
import { TAX_AND_COMMISSION_METRICS } from './metrics/impostos-comissao.metrics.js';
import { INDICATORS_METRICS } from './metrics/indicadores.metrics.js';
import { CUSTOMER_HEALTH_METRICS, INICIO_METRICS } from './metrics/inicio.metrics.js';
import { STOCK_MOVEMENTS_METRICS } from './metrics/movimentacoes-estoque.metrics.js';
import { OPERATIONAL_METRICS } from './metrics/operacional.metrics.js';
import { SALES_METRICS } from './metrics/vendas.metrics.js';

import type { MetricDefinition } from '../../../../shared/src/report-metric.types.js';

/*
 * F6-A3 (REQ-F6-024): catálogo de métricas dos relatórios. ARQUIVO DE JUNÇÃO a partir da A3: só o coordenador edita.
 * Cada tarefa que cria métricas (C1–C6, I1, I2) escreve as suas em `catalog/metrics/<dominio>.metrics.ts` e entrega no
 * relatório a linha exata que entra aqui (import + espalhamento na lista). O teste `report-metric-catalog.test.ts`
 * confere que o catálogo inteiro passa em `validateCatalog`.
 */

export const METRIC_CATALOG: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  ...PURCHASES_METRICS,
  ...CMV_METRICS,
  ...CONTRACTS_METRICS,
  ...FINANCE_METRICS,
  ...SALES_METRICS,
  ...TAX_AND_COMMISSION_METRICS,
  ...INVENTORY_METRICS,
  ...STOCK_MOVEMENTS_METRICS,
  ...INDICATORS_METRICS,
  ...OPERATIONAL_METRICS,
  ...INICIO_METRICS,
  ...CUSTOMER_HEALTH_METRICS,
  ...CONSTRUTOR_METRICS,
  // cada tarefa entrega a sua linha: o import e o espalhamento da lista de métricas dela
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
