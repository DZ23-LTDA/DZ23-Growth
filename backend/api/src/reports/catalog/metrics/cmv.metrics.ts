import type { MetricDefinition } from '../../../../../shared/src/report-metric.types.js';

/*
 * F6-C2 (REQ-F6-006, REQ-F6-025, REQ-F6-034): métricas do relatório de CMV (`reports/library/cmv.report.ts`).
 *
 * - "CMV" só aceita a base `movimento` (regra semântica da A3 em `validate-catalog.ts`; ADR-0009 §2.3): o CMV sai do razão
 *   de estoque, pela data do movimento. Margem bruta (CMV × faturamento) é métrica composta (R-F6-05) e fica com a C6.
 * - O valor é o que o razão GRAVOU em cada movimento (custo médio ponderado móvel da empresa, ADR-0007): o relatório não
 *   recalcula custo nenhum.
 * - Só para quem vê custo (R-F5-08, R-F5-20): o relatório inteiro é valor, então quem não vê custo recebe 403.
 *
 * Entra no catálogo pela junção (`reports/catalog/index.ts`): `import { CMV_METRICS } from './metrics/cmv.metrics.js';`
 * e `...CMV_METRICS,` dentro de `METRIC_CATALOG`.
 */

const REVEALED_BY: MetricDefinition['revealedBy'] = [{ resource: 'inventory', action: 'view' }];

const PERIOD = 'Período pela data do movimento no razão de estoque, no fuso da empresa (base movimento).';
const NOT_INCLUDED = 'Não inclui perdas, ajustes de inventário, contagens, transferências entre depósitos nem consumo de produção; a classificação contábil do CMV é da F8.';
const COST = 'Usa o custo gravado em cada movimento (custo médio ponderado móvel da empresa, ADR-0007) e não recalcula nada.';
const PEND_78 = 'Entradas por XML confirmadas desde a FIX-PEND-78 (22/12/2026) já abatem do custo os créditos recuperáveis conforme o regime (CPC 16); entradas anteriores ficaram com o custo da regra anterior (sem abater), e o custo médio — e por ele o CMV — mistura as duas regras enquanto houver estoque dessas entradas.';
const LEGACY = 'Movimentos antigos sem depósito (legado de antes da F5) não têm valor e não entram.';
const SCOPE = 'Unidade de negócio pelo depósito do movimento: o dono vê todos; os demais, os depósitos sem unidade e os das suas unidades (lista vazia = só os sem unidade).';
const COST_ONLY = 'Só para quem vê custo (dono, quem aprova compras ou estoque; R-F5-08 e R-F5-20).';

export const CMV_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'cmv',
    label: 'CMV (custo das mercadorias vendidas)',
    unit: 'centavos',
    basis: 'movimento',
    origin: {
      tables: ['inventory_stock_movements', 'inventory_locations'],
      columns: ['inventory_stock_movements.value_cents', 'inventory_stock_movements.movement_type', 'inventory_stock_movements.created_at', 'inventory_stock_movements.location_id'],
    },
    formula: 'Σ valor das saídas por venda, PDV e OS − Σ valor dos estornos e devoluções dessas saídas, no período, pelo custo médio do razão (ADR-0007). '
      + 'Saídas: sale_output, pos_sale e service_order_consume; estornos e devoluções: sale_reversal, pos_reversal e service_order_reversal.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      PERIOD,
      NOT_INCLUDED,
      'O estorno ou a devolução abate o CMV na data em que acontece, pelo valor da saída original, mesmo quando a saída é de outro período.',
      COST,
      PEND_78,
      LEGACY,
      'Conferido no bloco de conferência com o evento contábil do estoque (AccountingEvent do domínio inventory) no mesmo período.',
      SCOPE,
      COST_ONLY,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'estoque',
  },
  {
    key: 'cmv_saidas',
    label: 'CMV: saídas a custo por venda, PDV e OS',
    unit: 'centavos',
    basis: 'movimento',
    origin: {
      tables: ['inventory_stock_movements', 'inventory_locations'],
      columns: ['inventory_stock_movements.value_cents', 'inventory_stock_movements.movement_type', 'inventory_stock_movements.created_at'],
    },
    formula: 'Σ valor (sem sinal) das saídas sale_output, pos_sale e service_order_consume do razão de estoque no período.',
    refresh: 'tempo_real_na_consulta',
    limitations: [PERIOD, COST, PEND_78, LEGACY, SCOPE, COST_ONLY],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'estoque',
  },
  {
    key: 'cmv_estornos',
    label: 'CMV: estornos e devoluções das saídas',
    unit: 'centavos',
    basis: 'movimento',
    origin: {
      tables: ['inventory_stock_movements', 'inventory_locations'],
      columns: ['inventory_stock_movements.value_cents', 'inventory_stock_movements.movement_type', 'inventory_stock_movements.reverses_movement_id',
        'inventory_stock_movements.returned_movement_id', 'inventory_stock_movements.created_at'],
    },
    formula: 'Σ valor dos estornos totais e das devoluções parciais (sale_reversal, pos_reversal e service_order_reversal) do razão de estoque no período, pelo valor da saída original.',
    refresh: 'tempo_real_na_consulta',
    limitations: [PERIOD, 'Conta na data do estorno ou da devolução, mesmo quando a saída original é de outro período.', LEGACY, SCOPE, COST_ONLY],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'estoque',
  },
]);
