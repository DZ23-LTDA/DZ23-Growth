import type { MetricDefinition } from '../../../../../shared/src/report-metric.types.js';

/*
 * F6-C1 (REQ-F6-004, REQ-F6-024, REQ-F6-034): métricas do relatório de compras (`reports/library/purchases.report.ts`).
 * Cada uma com UMA base de período, origem, fórmula, atualização e limitações escritas (ADR-0009 §2.2 e §2.3).
 *
 * Decisão R-F6-03 do coordenador: a entrada física de mercadoria (base `movimento`) usa o rótulo "Entradas de
 * mercadoria", nunca "Recebido" — "Recebido" é dinheiro que entrou no caixa (outra métrica, outra base). As chaves
 * `compras_recebido` e `compras_recebido_liquido` ficam como o plano e a ADR as nomeiam (a chave não é rótulo).
 *
 * Entra no catálogo pela junção (`reports/catalog/index.ts`): `import { PURCHASES_METRICS } from './metrics/compras.metrics.js';`
 * e `...PURCHASES_METRICS,` dentro de `METRIC_CATALOG`.
 */

const REVEALED_BY: MetricDefinition['revealedBy'] = [{ resource: 'purchases', action: 'view' }];

const EMISSION = 'Emissão = aprovação do pedido (data da aprovação no fuso da empresa); rascunho e aguardando aprovação não contam.';
const CANCELLED = 'Pedido cancelado até o fim do período não conta; cancelado depois conta naquele período (o relatório mostra o que valia no fim do período).';
const SCOPE = 'Respeita a unidade de negócio (quem não é dono vê os registros sem unidade e os das suas unidades) e o "só os seus" de compras (só o que a pessoa criou).';

export const PURCHASES_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'compras_pedidos_emitidos',
    label: 'Pedidos de compra emitidos',
    unit: 'contagem',
    basis: 'emissao',
    origin: { tables: ['purchase_orders', 'purchase_order_lines'], columns: ['purchase_orders.approved_at', 'purchase_orders.status', 'purchase_orders.cancelled_at'] },
    formula: 'Quantidade de pedidos de compra aprovados no período (aprovado, parcialmente recebido ou recebido), cada pedido contado uma vez.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      EMISSION,
      CANCELLED,
      'Na visão por produto, o pedido com vários produtos conta em cada produto; o total conta cada pedido uma vez.',
      SCOPE,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'compras',
  },
  {
    key: 'compras_valor_pedido',
    label: 'Valor dos pedidos de compra',
    unit: 'centavos',
    basis: 'emissao',
    origin: { tables: ['purchase_orders', 'purchase_order_lines'], columns: ['purchase_order_lines.line_total_cents', 'purchase_orders.approved_at'] },
    formula: 'Σ valor das linhas (quantidade × preço unitário − desconto + IPI + ST) dos pedidos de compra emitidos no período.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Frete, seguro, outras despesas e desconto do cabeçalho do pedido não entram: o valor é o das mercadorias, para fechar por produto.',
      EMISSION,
      CANCELLED,
      SCOPE,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'compras',
  },
  {
    key: 'compras_recebido',
    label: 'Entradas de mercadoria',
    unit: 'centavos',
    basis: 'movimento',
    origin: { tables: ['purchase_receipts', 'purchase_receipt_lines'], columns: ['purchase_receipt_lines.cost_cents', 'purchase_receipts.confirmed_at', 'purchase_receipts.status'] },
    formula: 'Σ custo de entrada dos itens dos recebimentos de compra confirmados no período (data da confirmação no fuso da empresa).',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'É o custo que entrou no estoque (com frete, seguro, outras despesas e impostos rateados), não o dinheiro pago ao fornecedor: o pagamento está no financeiro.',
      'Na entrada por XML, o custo já sai sem os créditos de impostos recuperáveis pelo regime da empresa (como ICMS, PIS e COFINS), então pode ser menor que o total da nota; desde o início da cobrança de CBS e IBS, os impostos novos que o regime não recupera somam ao custo.',
      'Recebimento sem pedido também conta; recebimento em rascunho, em conferência ou cancelado não conta.',
      SCOPE,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'compras',
  },
  {
    key: 'compras_devolvido',
    label: 'Devoluções de compra',
    unit: 'centavos',
    basis: 'movimento',
    origin: { tables: ['purchase_returns', 'purchase_return_lines'], columns: ['purchase_return_lines.value_cents', 'purchase_returns.confirmed_at', 'purchase_returns.status'] },
    formula: 'Σ valor que saiu do estoque nas devoluções de compra confirmadas no período (data da confirmação), pelo custo da entrada, limitado ao valor em estoque.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'A diferença de custo da devolução fica fora, como no razão de estoque.',
      'A devolução conta na data dela, mesmo quando o recebimento é de outro período.',
      SCOPE,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'compras',
  },
  {
    key: 'compras_recebido_liquido',
    label: 'Entradas de mercadoria líquidas de devoluções',
    unit: 'centavos',
    basis: 'movimento',
    origin: {
      tables: ['purchase_receipts', 'purchase_receipt_lines', 'purchase_returns', 'purchase_return_lines'],
      columns: ['purchase_receipt_lines.cost_cents', 'purchase_return_lines.value_cents'],
    },
    formula: 'Entradas de mercadoria − Devoluções de compra, ambas pela data do movimento no período.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Conferida com o razão de estoque (compras e devoluções de compra) no bloco de conferência do relatório.',
      'Tem as limitações das entradas e das devoluções.',
      SCOPE,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'compras',
  },
  {
    key: 'compras_em_aberto',
    label: 'Pedidos de compra em aberto',
    unit: 'centavos',
    basis: 'posicao',
    origin: {
      tables: ['purchase_orders', 'purchase_order_lines', 'purchase_receipts', 'purchase_receipt_lines'],
      columns: ['purchase_order_lines.line_total_cents', 'purchase_order_lines.qty', 'purchase_receipt_lines.qty', 'purchase_receipts.confirmed_at'],
    },
    formula: 'No último dia do período: Σ por linha de pedido emitido e não cancelado até essa data de (valor da linha − parte entregue), com a parte entregue = valor da linha × quantidade entregue ÷ quantidade pedida, arredondada por NBR 5891 (meio-par), e nunca maior que o valor da linha.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Quantidade entregue = itens dos recebimentos confirmados até o fim do período ligados à linha do pedido, na unidade de compra; recebimento sem pedido não abate.',
      'Devolução de compra não reabre o pedido.',
      'Frete e despesas do cabeçalho do pedido não entram.',
      'É posição no fim do período: na visão por mês não aparece por linha, só no total.',
      SCOPE,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'compras',
  },
]);
