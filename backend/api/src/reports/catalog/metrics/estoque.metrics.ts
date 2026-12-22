import type { MetricDefinition } from '../../../../../shared/src/report-metric.types.js';

/*
 * F6-C5 (REQ-F6-005, REQ-F6-024, REQ-F6-027, REQ-F6-034): métricas da POSIÇÃO DE ESTOQUE (`reports/library/inventory.report.ts`).
 * Posição = Σ do razão de estoque até o fim da data (ADR-0007: o razão é a fonte única; custo médio ponderado da empresa).
 * Valor e custo só para quem vê custo (R-F5-08, R-F5-20); contagem cega ativa esconde o saldo de quem não aprova
 * inventário (FIX-O11A).
 *
 * Entra no catálogo pela junção (`reports/catalog/index.ts`): `import { INVENTORY_METRICS } from './metrics/estoque.metrics.js';`
 * e `...INVENTORY_METRICS,` dentro de `METRIC_CATALOG`.
 */

const SCOPE = 'Depósitos da unidade de quem vê: o dono vê todos; os demais, os depósitos sem unidade e os das suas unidades (lista vazia = só os sem unidade).';
const BLIND = 'Produto em contagem cega ativa no depósito: para quem não aprova inventário a quantidade e o valor saem vazios (e o total some), como nas telas do estoque (FIX-O11A).';
const LEGACY = 'Movimentos antigos sem depósito (legado de antes da F5) não entram na posição por depósito.';

export const INVENTORY_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'estoque_quantidade',
    label: 'Quantidade em estoque',
    unit: 'milesimos',
    basis: 'posicao',
    origin: { tables: ['inventory_stock_movements', 'inventory_locations', 'inventory_lots'], columns: ['inventory_stock_movements.quantity', 'inventory_stock_movements.created_at', 'inventory_stock_movements.location_id', 'inventory_stock_movements.lot_id'] },
    formula: 'Por depósito × lote × produto: Σ quantidade dos movimentos do razão de estoque até o fim da data da posição (fuso da empresa), em milésimos da unidade de estoque.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'O total soma unidades de produtos diferentes: serve para conferir, não como medida física.',
      SCOPE,
      BLIND,
      LEGACY,
    ],
    revealedBy: [{ resource: 'inventory', action: 'view' }],
    estimate: false,
    domain: 'estoque',
  },
  {
    key: 'estoque_valor',
    label: 'Valor do estoque',
    unit: 'centavos',
    basis: 'posicao',
    origin: { tables: ['inventory_stock_movements', 'inventory_item_stock'], columns: ['inventory_stock_movements.value_cents', 'inventory_stock_movements.created_at', 'inventory_item_stock.stock_value_cents'] },
    formula: 'Por depósito × lote × produto: Σ valor (com sinal) dos movimentos do razão de estoque até o fim da data da posição, pelo custo médio ponderado móvel da empresa (ADR-0007).',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Só para quem vê custo (dono, quem aprova compras ou estoque; R-F5-08 e R-F5-20); para os demais sai vazio.',
      'O custo é da empresa (ADR-0007 §2.3): o valor de um depósito é a parte do razão que passou por ele, não um custo próprio do depósito.',
      'Conferido no bloco de conferência com o valor guardado por produto (inventory_item_stock) voltado à data, quando a pessoa vê a empresa inteira sem filtro.',
      SCOPE,
      BLIND,
    ],
    revealedBy: [{ resource: 'inventory', action: 'view' }],
    estimate: false,
    domain: 'estoque',
  },
  {
    key: 'estoque_custo_medio_exibido',
    label: 'Custo médio unitário (exibição)',
    unit: 'centavos',
    basis: 'posicao',
    origin: { tables: ['inventory_stock_movements'], columns: ['inventory_stock_movements.value_cents', 'inventory_stock_movements.quantity'] },
    formula: 'Valor do estoque da linha ÷ quantidade da linha, em reais com 4 casas (texto), arredondado por NBR 5891 (meio-par). Só exibição: nunca entra em soma nem em conta.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Só exibição (texto com 4 casas); o custo que vale nas contas é o valor do razão.',
      'Quantidade zero ou negativa: sem custo médio (vazio).',
      'Só para quem vê custo; para os demais sai vazio.',
      BLIND,
    ],
    revealedBy: [{ resource: 'inventory', action: 'view' }],
    estimate: false,
    domain: 'estoque',
  },
]);
