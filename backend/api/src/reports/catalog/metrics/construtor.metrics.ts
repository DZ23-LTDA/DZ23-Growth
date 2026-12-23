import type { MetricDefinition } from '../../../../../shared/src/report-metric.types.js';

/*
 * F6-D1 / R-F6-08 (PEND-97; REQ-F6-010, REQ-F6-024): as 9 métricas que o CONSTRUTOR usa (`reports/builder/datasets/*`) e que
 * nenhuma tarefa da biblioteca entregou. Unidade e base são as do `CATALOGO_TESTE_B3` (`report-datasets.test.ts`); os
 * rótulos são os do README da B3 e passam nas regras R-F6-02/03 (nada de "Receita" nem "Recebido" aqui: a entrada física de
 * mercadoria é "Entradas de mercadoria"). Cada uma com UMA base de período, origem, fórmula, atualização e limitações
 * escritas (ADR-0009 §2.2). Nenhuma é estimativa.
 *
 * Entra no catálogo pela junção (`reports/catalog/index.ts`):
 *   `import { CONSTRUTOR_METRICS } from './metrics/construtor.metrics.js';` e `...CONSTRUTOR_METRICS,` dentro de `METRIC_CATALOG`.
 * Até a junção, quem executa o construtor (`builder/run-definition.ts`) junta esta lista ao catálogo na busca das métricas.
 */

const COMPANY = 'Relatório da empresa ativa; outras empresas do grupo ficam de fora.';
const BUILDER = 'Métrica do construtor de relatórios: soma do conjunto de dados no período escolhido, com o acesso de quem abre.';

export const CONSTRUTOR_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'vendas_itens_quantidade',
    label: 'Quantidade vendida dos itens',
    unit: 'milesimos',
    basis: 'emissao',
    origin: {
      tables: ['sales_document_items', 'sales_documents', 'pos_sale_items', 'pos_sales'],
      columns: ['sales_document_items.quantity', 'sales_documents.issue_date', 'sales_documents.status', 'sales_documents.origin', 'pos_sale_items.quantity', 'pos_sales.business_date', 'pos_sales.status'],
    },
    formula: 'Σ quantidade dos itens das vendas confirmadas de Vendas (sem as vendas do PDV espelhadas) + Σ quantidade dos itens das vendas concluídas do caixa, no período, em milésimos.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      BUILDER,
      'A venda do PDV conta uma vez, pelo caixa (pelo dia da venda no fuso da empresa); o espelho dela em Vendas (origem pdv) fica fora.',
      'Quantidade de Vendas com mais de 3 casas é arredondada por item em milésimos (NBR 5891); a do caixa já tem 3 casas.',
      'Soma unidades de produtos diferentes: só faz sentido agrupada por produto.',
      'Vendas de Vendas não têm unidade de negócio; as do caixa respeitam a unidade de quem vê.',
      COMPANY,
    ],
    revealedBy: [{ resource: 'sales', action: 'view' }, { resource: 'pos', action: 'view' }],
    estimate: false,
    domain: 'vendas',
  },
  {
    key: 'titulos_valor',
    label: 'Valor das parcelas',
    unit: 'centavos',
    basis: 'competencia',
    origin: { tables: ['fin_installments', 'fin_documents'], columns: ['fin_installments.amount_cents', 'fin_installments.status', 'fin_documents.competence_date', 'fin_documents.direction'] },
    formula: 'Σ valor das parcelas a receber e a pagar (fora as canceladas e renegociadas), pela data de competência do documento, no período.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      BUILDER,
      'Junta receber e pagar quando não se filtra a direção: agrupe ou filtre por "Receber ou pagar" para não somar os dois lados.',
      'Não inclui juros, multa nem desconto da baixa; não é receita da DRE nem dinheiro recebido.',
      'Cortada pelo centro de custo, pela conta e pelo "só os seus" de quem vê (o resultado avisa "parcial").',
      COMPANY,
    ],
    revealedBy: [{ resource: 'finance_receivables', action: 'view' }, { resource: 'finance_payables', action: 'view' }],
    estimate: false,
    domain: 'financeiro',
  },
  {
    key: 'titulos_em_aberto',
    label: 'Em aberto das parcelas',
    unit: 'centavos',
    basis: 'competencia',
    origin: { tables: ['fin_installments', 'fin_documents'], columns: ['fin_installments.amount_cents', 'fin_installments.paid_cents', 'fin_installments.status', 'fin_documents.competence_date'] },
    formula: 'Σ (valor − pago) das parcelas abertas ou parciais cujo documento tem competência no período.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      BUILDER,
      'O em aberto é o da hora da consulta (o que falta pagar hoje), filtrado pela competência: não é a posição numa data passada.',
      'Junta receber e pagar quando não se filtra a direção.',
      'Cortada pelo centro de custo, pela conta e pelo "só os seus" de quem vê.',
      COMPANY,
    ],
    revealedBy: [{ resource: 'finance_receivables', action: 'view' }, { resource: 'finance_payables', action: 'view' }],
    estimate: false,
    domain: 'financeiro',
  },
  {
    key: 'titulos_quantidade',
    label: 'Quantidade de parcelas',
    unit: 'contagem',
    basis: 'competencia',
    origin: { tables: ['fin_installments', 'fin_documents'], columns: ['fin_installments.id', 'fin_installments.status', 'fin_documents.competence_date'] },
    formula: 'Quantidade de parcelas (fora as canceladas e renegociadas) cujo documento tem competência no período.',
    refresh: 'tempo_real_na_consulta',
    limitations: [BUILDER, 'Cada parcela conta uma vez, a receber ou a pagar.', 'Cortada pelo centro de custo, pela conta e pelo "só os seus" de quem vê.', COMPANY],
    revealedBy: [{ resource: 'finance_receivables', action: 'view' }, { resource: 'finance_payables', action: 'view' }],
    estimate: false,
    domain: 'financeiro',
  },
  {
    key: 'estoque_quantidade_movimentada',
    label: 'Quantidade movimentada no estoque',
    unit: 'milesimos',
    basis: 'movimento',
    origin: { tables: ['inventory_stock_movements'], columns: ['inventory_stock_movements.quantity', 'inventory_stock_movements.movement_type', 'inventory_stock_movements.created_at'] },
    formula: 'Σ quantidade com sinal dos movimentos do razão de estoque (entrada soma, saída subtrai), pela data de negócio do movimento no fuso da empresa, em milésimos.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      BUILDER,
      'A soma do período é a variação, não o saldo numa data (o saldo está na posição de estoque da biblioteca).',
      'Quem não é dono vê só movimentos sem unidade e os das suas unidades.',
      COMPANY,
    ],
    revealedBy: [{ resource: 'inventory', action: 'view' }],
    estimate: false,
    domain: 'estoque',
  },
  {
    key: 'estoque_valor_movimentado',
    label: 'Valor movimentado no estoque',
    unit: 'centavos',
    basis: 'movimento',
    origin: { tables: ['inventory_stock_movements'], columns: ['inventory_stock_movements.value_cents', 'inventory_stock_movements.movement_type', 'inventory_stock_movements.created_at'] },
    formula: 'Σ valor com sinal dos movimentos do razão de estoque (custo pelo custo médio do razão, ADR-0007), pela data de negócio do movimento.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      BUILDER,
      'Só para quem vê custo do estoque (R-F5-08, R-F5-20); sem isso a medida é recusada, nunca devolvida vazia.',
      'Não é o CMV: soma todos os tipos de movimento (o CMV está no relatório de CMV da biblioteca).',
      'Movimentos antigos sem depósito têm valor zero.',
      COMPANY,
    ],
    revealedBy: [{ resource: 'inventory', action: 'view' }],
    estimate: false,
    domain: 'estoque',
  },
  {
    key: 'compras_quantidade_recebida',
    label: 'Quantidade de mercadoria que entrou',
    unit: 'milesimos',
    basis: 'movimento',
    origin: { tables: ['purchase_receipt_lines', 'purchase_receipts'], columns: ['purchase_receipt_lines.stock_qty', 'purchase_receipts.status', 'purchase_receipts.confirmed_at'] },
    formula: 'Σ quantidade em unidade de estoque das linhas dos recebimentos confirmados, pela data de negócio da confirmação, em milésimos.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      BUILDER,
      'Devolução de compra não abate aqui (o líquido está no relatório de compras da biblioteca).',
      'Soma unidades de produtos diferentes: só faz sentido agrupada por produto.',
      'Quem não é dono vê só recebimentos sem unidade e os das suas unidades; no "só os seus", só os que criou.',
      COMPANY,
    ],
    revealedBy: [{ resource: 'purchases', action: 'view' }],
    estimate: false,
    domain: 'compras',
  },
  {
    key: 'compras_recebimentos_quantidade',
    label: 'Entradas de mercadoria confirmadas',
    unit: 'contagem',
    basis: 'movimento',
    origin: { tables: ['purchase_receipts'], columns: ['purchase_receipts.id', 'purchase_receipts.status', 'purchase_receipts.confirmed_at'] },
    formula: 'Quantidade de recebimentos de compra confirmados (cada recebimento uma vez), pela data de negócio da confirmação.',
    refresh: 'tempo_real_na_consulta',
    limitations: [BUILDER, 'Rascunho, em conferência e cancelado não contam.', 'Quem não é dono vê só recebimentos sem unidade e os das suas unidades.', COMPANY],
    revealedBy: [{ resource: 'purchases', action: 'view' }],
    estimate: false,
    domain: 'compras',
  },
  {
    key: 'contratos_cobrancas_quantidade',
    label: 'Cobranças geradas dos contratos',
    unit: 'contagem',
    basis: 'competencia',
    origin: { tables: ['sales_contract_billings', 'sales_contracts'], columns: ['sales_contract_billings.id', 'sales_contract_billings.status', 'sales_contract_billings.competence'] },
    formula: 'Quantidade de cobranças geradas dos contratos recorrentes, pela competência (mês) da cobrança; cobrança cancelada não conta.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      BUILDER,
      'O período vale pelos meses inteiros que toca (competência AAAA-MM).',
      'Contratos não têm unidade de negócio; no "só os seus", só os contratos de quem vê.',
      COMPANY,
    ],
    revealedBy: [{ resource: 'contracts', action: 'view' }],
    estimate: false,
    domain: 'contratos',
  },
]);
