import { GOODS_MARGIN_NOTE, MARGIN_NOTE, OVERDUE_NOTE, PMR_CARD_NOTE, SALE_TAXES_NOTE } from '../../../../../shared/src/report-metric-texts.js';
import type { MetricDefinition } from '../../../../../shared/src/report-metric.types.js';

/*
 * F6-C6 (REQ-F6-008, REQ-F6-025, REQ-F6-038; ADR-0009 §2.3; decisão 9 do plano; R-F6-05): métricas NOVAS dos indicadores
 * (`reports/library/kpis.report.ts`). O ticket médio (`ticket_medio`, C5) e a receita recorrente mensal dos contratos
 * (`contratos_receita_recorrente_mensal`, C3) já estão no catálogo e são só reaproveitados.
 *
 * Semântica (GOAL §9): margem NÃO é lucro (o lucro é o "Resultado da DRE gerencial", outra métrica); a margem bruta é
 * gerencial (não contábil) e é COMPOSTA (R-F6-05; R-F6-61): faturamento líquido de devoluções pela emissão (C5) e CMV pelo movimento (C2). Inadimplência é
 * posição no fim do período; PMR e PMP são das baixas com dinheiro do período (caixa; R-F6-84 b). Percentual em pontos-base inteiros (base 0 →
 * vazio, "sem base"); dias inteiros pela NBR 5891.
 *
 * Entra no catálogo pela junção (`reports/catalog/index.ts`): `import { INDICATORS_METRICS } from './metrics/indicadores.metrics.js';`
 * e `...INDICATORS_METRICS,` dentro de `METRIC_CATALOG`.
 */

const COMPANY = 'Relatório da empresa ativa; outras empresas do grupo ficam de fora.';
const PEND_93 = 'Definição gerencial escolhida para este indicador; o seu contador pode usar outra.';
const FULL_VIEW_FINANCE = 'Só aparece para quem vê os títulos da empresa inteira (sem "só os seus" e sem centro de custo ou conta restritos); senão sai vazio, com o motivo.';
const SETTLEMENTS = 'Baixas do período = baixas com data de pagamento no período e não estornadas até o fim dele. O estorno posterior não muda este período: desconta a baixa, com os dias dela, no período em que aconteceu.';
const CASH_ONLY = 'Só contam as baixas em que houve dinheiro de fato (recebimento ou pagamento). Devolução, retenção na nota e outras baixas sem dinheiro ficam fora.';
const ADVANCE = 'Baixa com data de pagamento antes da emissão do título (adiantamento) fica fora da média (dias negativos são recusados) e aparece na conferência.';
const EMISSION = 'Emissão do título = data de competência do documento financeiro.';
const STOCK_ACCESS = 'Só para quem vê estoque E custo e todos os depósitos da empresa; contagem cega ativa esconde o indicador para quem não aprova inventário.';
const STOCK_RULES = 'Pelas regras dos indicadores do estoque: saídas por venda, PDV, OS e produção menos devoluções, pela data do movimento; estoque médio = (valor de abertura + valor de fechamento) ÷ 2, pela posição no começo e no fim do período.';
const STOCK_PERIOD = 'O período não pode terminar depois de hoje (o dia ainda não aconteceu): nesse caso o indicador sai vazio.';

export const INDICATORS_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'margem_bruta_gerencial_bp',
    label: 'Margem bruta gerencial',
    unit: 'pontos_base',
    basis: 'composta',
    components: [
      { metricKey: 'faturamento_liquido_devolucoes', basis: 'emissao' },
      { metricKey: 'cmv', basis: 'movimento' },
    ],
    origin: {
      tables: ['sales_documents', 'pos_sales', 'fin_ledger_entries', 'fin_settlements', 'fin_documents', 'fin_categories', 'fiscal_documents', 'fiscal_document_origins', 'fiscal_tax_calculations', 'fiscal_price_compositions',
        'inventory_stock_movements', 'inventory_locations', 'service_orders'],
      columns: ['sales_documents.total', 'fiscal_price_compositions.net_cents', 'sales_documents.issue_date', 'pos_sales.total_cents', 'pos_sales.business_date', 'fin_ledger_entries.amount_cents', 'fin_ledger_entries.entry_date',
        'inventory_stock_movements.value_cents', 'inventory_stock_movements.created_at', 'inventory_stock_movements.sale_id'],
    },
    formula: '(receita líquida − CMV) ÷ receita líquida, em pontos-base inteiros (1 % = 100 bp) arredondados pela NBR 5891, com receita líquida = faturamento − devoluções do período − ICMS, PIS e Cofins das notas de venda, sem o que foi vendido de item sem custo lançado (nem o imposto dele). '
      + 'Ex.: faturamento 150000, impostos 38378 e CMV 74415 → 37207 ÷ 111622 = 33,333 % → 3333 bp. Sem receita líquida positiva no período: vazio ("sem base"), nunca 0.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      MARGIN_NOTE,
      SALE_TAXES_NOTE,
      'Composta: faturamento líquido de devoluções pela data de emissão da venda (base emissão, relatório de vendas por canal) e CMV do razão de estoque (base movimento).',
      'O custo conta no dia da venda, o mesmo do faturamento dela, em Vendas, no caixa e na ordem de serviço. Peça de ordem ainda não faturada espera a venda. Por isso o CMV daqui pode diferir do relatório de CMV, que usa sempre a data do movimento, quando a baixa ou a volta do estoque acontece em outro período.',
      'Item vendido sem custo lançado (nenhuma saída de estoque com valor) fica fora da conta, na venda e na devolução: com ele, a margem sairia maior do que é. Kit com um componente sem custo sai inteiro, com o custo dos outros componentes. O relatório avisa quanto da venda ficou de fora e de quais itens falta o custo.',
      'Se nenhuma venda do período tem custo e falta a baixa do estoque de alguma, a margem fica vazia, com o aviso dos itens: sem custo ela daria 100 %.',
      'Venda cancelada em outro período: aqui, o custo dela sai do mês da venda, junto com o faturamento; no relatório de CMV, sai no mês do cancelamento.',
      'A nota de devolução reduz o faturamento líquido no dia em que o financeiro a lançou. O custo só diminui quando a volta da mercadoria foi registrada no estoque, e sai nesse mesmo dia, qualquer que seja o dia do registro: o mês da venda não muda. Nota cancelada: a venda e o custo voltam juntos.',
      'Margem bruta GERENCIAL, não contábil, e não é lucro: o lucro é o resultado da DRE gerencial.',
      'Só aparece com a visão completa das duas fontes: vendas e caixa da empresa inteira (sem "só os seus") e estoque com custo de todos os depósitos; senão sai vazia, com o motivo.',
      PEND_93,
      COMPANY,
    ],
    revealedBy: [{ resource: 'sales', action: 'view' }, { resource: 'pos', action: 'view' }, { resource: 'inventory', action: 'view' }],
    estimate: false,
    domain: 'indicadores',
  },
  {
    key: 'margem_mercadoria_bp',
    label: 'Margem da mercadoria',
    unit: 'pontos_base',
    basis: 'composta',
    components: [
      { metricKey: 'vendas_itens_faturamento', basis: 'emissao' },
      { metricKey: 'devolucoes_vendas', basis: 'emissao' },
      { metricKey: 'cmv', basis: 'movimento' },
    ],
    origin: {
      tables: ['sales_documents', 'sales_document_items', 'pos_sales', 'pos_sale_items', 'catalog_items', 'catalog_item_variants', 'fiscal_price_compositions', 'fiscal_price_composition_lines', 'fin_ledger_entries', 'fin_settlements',
        'fin_documents', 'fin_categories', 'fiscal_documents', 'fiscal_document_origins', 'fiscal_tax_calculations', 'inventory_stock_movements', 'inventory_locations', 'service_orders'],
      columns: ['sales_document_items.line_total', 'sales_document_items.allocated_discount', 'sales_documents.issue_date', 'pos_sale_items.unit_price_cents', 'pos_sales.business_date', 'catalog_items.type',
        'fiscal_price_composition_lines.product_cents', 'fin_ledger_entries.amount_cents', 'fin_ledger_entries.entry_date', 'inventory_stock_movements.value_cents', 'inventory_stock_movements.created_at', 'inventory_stock_movements.sale_id'],
    },
    formula: '(mercadoria vendida − mercadoria devolvida − ICMS, PIS e Cofins dela − custo dela) ÷ (mercadoria vendida − mercadoria devolvida − ICMS, PIS e Cofins dela), em pontos-base inteiros (1 % = 100 bp) arredondados pela NBR 5891. '
      + 'Ex., sem imposto: 100000 de mercadoria com custo 60000 → 40000 ÷ 100000 → 4000 bp. Sem venda de mercadoria no período: vazio ("sem base"), nunca 0.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      GOODS_MARGIN_NOTE,
      SALE_TAXES_NOTE,
      'O imposto do frete, do seguro e de outras despesas que entraram na nota não sai da mercadoria. Devolução: o imposto volta item a item, na quantidade devolvida.',
      'Composta: itens vendidos e devoluções pela data deles (base emissão) e custo pelo razão de estoque (base movimento).',
      'Mercadoria = item cadastrado como produto ou kit, pelo tipo que ele tem hoje no cadastro. O que o caixa vendeu sem cadastro conta como mercadoria.',
      'O valor do item é o vendido, sem o desconto (o dele e a parte dele no desconto da venda) e sem CBS, IBS, IPI e ICMS-ST cobrados do cliente.',
      'A peça vendida em ordem de serviço conta como mercadoria, com o custo dela, no dia da venda da ordem. Peça de ordem ainda não faturada espera a venda.',
      'Item vendido sem custo lançado (nenhuma saída de estoque com valor) fica fora da conta, na venda e na devolução, e o relatório avisa de quais itens falta o custo. Do kit, valem os componentes que são produto, os da época da venda; no kit vendido no caixa antes de o sistema guardar a composição, os de hoje, e o relatório avisa que a margem é aproximada. Falta o custo de um, o kit sai inteiro, na venda e no custo.',
      'O custo conta no dia da venda, mesmo que a baixa do estoque tenha sido feita em outro dia. A nota de devolução tira a venda no dia em que o financeiro a lançou; o custo só diminui quando a volta foi registrada no estoque, e sai nesse mesmo dia.',
      'Regra gerencial, versão 1, ainda não conferida por contador. Se o contador escolher outra, ela entra como versão nova, com a data em que começa a valer.',
      'Não é contábil nem é lucro: o lucro é o resultado da DRE gerencial.',
      'Só aparece com a visão completa das duas fontes: vendas e caixa da empresa inteira (sem "só os seus") e estoque com custo de todos os depósitos; senão sai vazia, com o motivo.',
      COMPANY,
    ],
    revealedBy: [{ resource: 'sales', action: 'view' }, { resource: 'pos', action: 'view' }, { resource: 'inventory', action: 'view' }],
    estimate: false,
    domain: 'indicadores',
  },
  {
    key: 'inadimplencia_bp',
    label: 'Inadimplência',
    unit: 'pontos_base',
    basis: 'posicao',
    origin: {
      tables: ['fin_documents', 'fin_installments', 'fin_settlements'],
      columns: ['fin_documents.direction', 'fin_documents.status', 'fin_installments.due_date', 'fin_installments.amount_cents', 'fin_installments.status',
        'fin_settlements.kind', 'fin_settlements.reversal_of', 'fin_settlements.paid_on', 'fin_settlements.principal_cents'],
    },
    formula: 'Em aberto vencido ÷ total com vencimento no período, das parcelas a receber, em pontos-base (NBR 5891). '
      + 'Aberto vencido = parcela com vencimento no período e já vencida no dia da posição (o fim do período, ou hoje se o período ainda não acabou), menos as baixas '
      + 'não estornadas pagas até esse dia. Ex.: 15000 ÷ 100000 → 1500 bp. Sem parcela com vencimento no período: vazio ("sem base").',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Posição no último dia do período (ou hoje, se o período ainda não acabou): vence no próprio dia da posição ainda não é vencido.',
      OVERDUE_NOTE,
      'Entram só as parcelas que vencem dentro do período; o resumo e o financeiro mostram as vencidas de qualquer data.',
      'Parcela cancelada ou renegociada e título cancelado ficam fora do numerador e do denominador (pela situação de hoje); a parcela nova da renegociação entra pelo vencimento dela.',
      'O aberto é o valor da parcela menos o principal baixado; multa, juros e desconto não entram.',
      FULL_VIEW_FINANCE,
      PEND_93,
      COMPANY,
    ],
    revealedBy: [{ resource: 'finance_receivables', action: 'view' }],
    estimate: false,
    domain: 'indicadores',
  },
  {
    key: 'pmr_dias',
    label: 'Prazo médio de recebimento (PMR)',
    unit: 'dias',
    basis: 'caixa',
    origin: {
      tables: ['fin_documents', 'fin_installments', 'fin_settlements'],
      columns: ['fin_documents.direction', 'fin_documents.competence_date', 'fin_settlements.kind', 'fin_settlements.reversal_of', 'fin_settlements.paid_on',
        'fin_settlements.principal_cents', 'fin_settlements.bank_account_id'],
    },
    formula: 'Média dos dias entre a emissão do título a receber e a baixa com dinheiro, ponderada pelo valor baixado (principal) no período: Σ(valor × dias) ÷ Σ valor, '
      + 'em dias inteiros pela NBR 5891. Ex.: 30000 em 10 dias e 70000 em 40 dias → 3.100.000 ÷ 100.000 = 31. Sem baixa com dinheiro no período: vazio.',
    refresh: 'tempo_real_na_consulta',
    limitations: [CASH_ONLY, PMR_CARD_NOTE, SETTLEMENTS, EMISSION, ADVANCE, FULL_VIEW_FINANCE, PEND_93, COMPANY],
    revealedBy: [{ resource: 'finance_receivables', action: 'view' }],
    estimate: false,
    domain: 'indicadores',
  },
  {
    key: 'pmp_dias',
    label: 'Prazo médio de pagamento (PMP)',
    unit: 'dias',
    basis: 'caixa',
    origin: {
      tables: ['fin_documents', 'fin_installments', 'fin_settlements'],
      columns: ['fin_documents.direction', 'fin_documents.competence_date', 'fin_settlements.kind', 'fin_settlements.reversal_of', 'fin_settlements.paid_on',
        'fin_settlements.principal_cents', 'fin_settlements.bank_account_id'],
    },
    formula: 'Média dos dias entre a emissão do título a pagar e a baixa com dinheiro, ponderada pelo valor baixado (principal) no período: Σ(valor × dias) ÷ Σ valor, '
      + 'em dias inteiros pela NBR 5891. Ex.: 20000 em 15 dias e 20000 em 45 dias → 1.200.000 ÷ 40.000 = 30. Sem baixa com dinheiro no período: vazio.',
    refresh: 'tempo_real_na_consulta',
    limitations: [CASH_ONLY, SETTLEMENTS, EMISSION, ADVANCE, FULL_VIEW_FINANCE, PEND_93, COMPANY],
    revealedBy: [{ resource: 'finance_payables', action: 'view' }],
    estimate: false,
    domain: 'indicadores',
  },
  {
    key: 'giro_estoque',
    label: 'Giro do estoque (valor)',
    unit: 'milesimos',
    basis: 'movimento',
    origin: {
      tables: ['inventory_stock_movements', 'inventory_item_stock', 'inventory_locations'],
      columns: ['inventory_stock_movements.value_cents', 'inventory_stock_movements.movement_type', 'inventory_stock_movements.created_at',
        'inventory_item_stock.stock_value_cents'],
    },
    formula: 'Saídas a custo do período ÷ estoque médio a custo, com 2 casas pela NBR 5891 (a regra dos indicadores do estoque), devolvido em milésimos de giro '
      + '(ex.: giro 0,28 → 280). Sem estoque médio: vazio ("sem base").',
    refresh: 'tempo_real_na_consulta',
    limitations: [STOCK_RULES, 'É o giro do período escolhido, sem converter para o ano: 0,28 em um mês não se compara com 0,28 em um ano.', 'Tem 2 casas: um giro menor que 0,005 aparece como 0, mesmo havendo saída.', STOCK_ACCESS, STOCK_PERIOD, COMPANY],
    revealedBy: [{ resource: 'inventory', action: 'view' }],
    estimate: false,
    domain: 'indicadores',
  },
  {
    key: 'cobertura_dias',
    label: 'Cobertura do estoque em dias',
    unit: 'dias',
    basis: 'movimento',
    origin: {
      tables: ['inventory_stock_movements', 'inventory_item_stock', 'inventory_locations'],
      columns: ['inventory_stock_movements.value_cents', 'inventory_stock_movements.movement_type', 'inventory_stock_movements.created_at',
        'inventory_item_stock.stock_value_cents'],
    },
    formula: 'Valor de fechamento × dias do período ÷ saídas a custo do período (a regra dos indicadores do estoque, 2 casas), arredondado a dias inteiros pela NBR 5891. '
      + 'Sem saída no período: vazio ("sem base").',
    refresh: 'tempo_real_na_consulta',
    limitations: [STOCK_RULES, 'Dias inteiros: o valor dos indicadores do estoque (2 casas) arredondado pela NBR 5891 (meio-par).', STOCK_ACCESS, STOCK_PERIOD, COMPANY],
    revealedBy: [{ resource: 'inventory', action: 'view' }],
    estimate: false,
    domain: 'indicadores',
  },
]);
