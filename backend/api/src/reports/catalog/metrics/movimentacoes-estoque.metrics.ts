import type { MetricDefinition } from '../../../../../shared/src/report-metric.types.js';

/*
 * F6-C7 (R-F6-22; REQ-F6-005, REQ-F6-024, REQ-F6-027): métricas do relatório "Movimentações de estoque"
 * (`reports/library/stock-movements.report.ts`), todas com base `movimento` (data do movimento no fuso da empresa). O valor
 * movimentado reaproveita `estoque_valor_movimentado` (`construtor.metrics.ts`), já no catálogo.
 *
 * Entra no catálogo pela junção (`reports/catalog/index.ts`):
 *   `import { STOCK_MOVEMENTS_METRICS } from './metrics/movimentacoes-estoque.metrics.js';` e `...STOCK_MOVEMENTS_METRICS,`.
 */

const SCOPE = 'Depósitos da unidade de quem vê: o dono vê todos; os demais, os depósitos sem unidade e os das suas unidades (lista vazia = só os sem unidade).';
const COMPANY = 'Relatório da empresa ativa; outras empresas do grupo ficam de fora.';
const BLIND = 'Com algum produto do período em contagem cega, sai vazio para quem não aprova inventário: a soma deixaria deduzir a quantidade oculta.';
const LEGACY = 'Movimentos antigos sem depósito (de antes do razão atual) aparecem na lista e não entram na soma: o saldo deles já está na abertura do estoque.';
const MIXED_UNITS = 'Soma unidades de produtos diferentes: serve para conferir, não como medida física.';

const base = {
  basis: 'movimento',
  refresh: 'tempo_real_na_consulta',
  revealedBy: [{ resource: 'inventory', action: 'view' }],
  estimate: false,
  domain: 'estoque',
} as const satisfies Partial<MetricDefinition>;

const count = (key: string, label: string, formula: string): MetricDefinition => ({
  ...base, key, label, formula, unit: 'contagem', revealedBy: [...base.revealedBy],
  origin: { tables: ['inventory_stock_movements'], columns: ['inventory_stock_movements.movement_type', 'inventory_stock_movements.created_at'] },
  limitations: ['Conta movimentos, não quantidade de produto.',
    'A contagem inclui os movimentos antigos sem depósito (de antes do razão atual); as somas de quantidade não incluem.', SCOPE, COMPANY],
});

const quantity = (key: string, label: string, formula: string): MetricDefinition => ({
  ...base, key, label, formula, unit: 'milesimos', revealedBy: [...base.revealedBy],
  origin: { tables: ['inventory_stock_movements'], columns: ['inventory_stock_movements.quantity', 'inventory_stock_movements.created_at', 'inventory_stock_movements.location_id'] },
  limitations: [MIXED_UNITS, BLIND, LEGACY, SCOPE, COMPANY],
});

export const STOCK_MOVEMENTS_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  count('movimentacoes_estoque_total', 'Movimentações de estoque', 'Quantidade de movimentos do razão de estoque no período.'),
  count('movimentacoes_estoque_entradas', 'Entradas no estoque (movimentos)',
    'Quantidade de movimentos de entrada no período: compra, entrada manual, produção, transferência recebida, abertura e volta de venda, de venda do caixa ou de ordem de serviço. Estorno manual e estorno de produção contam em Ajustes.'),
  count('movimentacoes_estoque_saidas', 'Saídas do estoque (movimentos)',
    'Quantidade de movimentos de saída no período: venda, caixa, ordem de serviço, saída manual, consumo de produção, transferência enviada e devolução de compra.'),
  count('movimentacoes_estoque_ajustes', 'Ajustes de estoque (movimentos)', 'Quantidade de ajustes no período: ajuste manual, ajuste de contagem de inventário, estorno manual e estorno de produção.'),
  quantity('movimentacoes_estoque_quantidade_entrou', 'Quantidade que entrou no estoque', 'Σ quantidade dos movimentos que somam ao estoque no período, inclusive ajuste de sobra, em milésimos.'),
  quantity('movimentacoes_estoque_quantidade_saiu', 'Quantidade que saiu do estoque', 'Σ quantidade dos movimentos que tiram do estoque no período, inclusive ajuste de falta, em milésimos.'),
  quantity('movimentacoes_estoque_quantidade_variacao', 'Variação da quantidade em estoque',
    'Quantidade que entrou − quantidade que saiu no período; sem filtro de tipo, é a diferença entre a posição no fim e no começo do período.'),
]);
