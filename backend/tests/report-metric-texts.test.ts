import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  CARD_BALANCE_NOTE, CARD_NOTE, GOODS_MARGIN_NOTE, MARGIN_NOTE, METRIC_NOTICES, METRIC_PERIOD_KEYS, metricPeriodText, OFFLINE_NOTE, PMR_CARD_NOTE,
} from '../shared/src/report-metric-texts.js';
import { REPORT_DATASETS } from '../api/src/reports/builder/datasets/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';

/*
 * F6-FIX-TEXTOS: a explicação de cada número diz a data que a conta usa, e o nome é o mesmo no catálogo, na biblioteca, no construtor e no
 * resumo (o arquivo exportado usa o rótulo das colunas).
 */

const metricOf = (key: string) => {
  const metric = METRIC_CATALOG.find((item) => item.key === key);
  if (!metric) throw new Error(`métrica ${key} ausente no catálogo`);
  return metric;
};
const limitationsOf = (key: string): string => metricOf(key).limitations.join(' ');

/** Escrito à mão a partir das consultas: a data que filtra (coluna da origem no catálogo; `null` = retrato) e o que o texto precisa dizer. */
const NOW = /na hora da consulta/u;
const END = /último dia do período/u;
const SALE = /data da venda.*data de emissão.*chegou ao servidor/isu;
const NET = /chegou ao servidor.*nota de devolução/isu;
const DATES: ReadonlyArray<readonly [keys: string, columns: readonly string[], text: RegExp]> = [
  ['faturamento vendas_itens_faturamento vendas_itens_quantidade', ['sales_documents.issue_date', 'pos_sales.business_date'], SALE],
  ['faturamento_liquido_devolucoes', ['sales_documents.issue_date', 'pos_sales.business_date', 'fin_ledger_entries.entry_date'], NET],
  ['devolucoes_vendas', ['fin_ledger_entries.entry_date'], /nota de devolução foi lançada/u],
  ['cmv cmv_saidas movimentacoes_estoque_total movimentacoes_estoque_entradas movimentacoes_estoque_saidas movimentacoes_estoque_ajustes '
    + 'movimentacoes_estoque_quantidade_entrou movimentacoes_estoque_quantidade_saiu movimentacoes_estoque_quantidade_variacao estoque_quantidade_movimentada '
    + 'estoque_valor_movimentado giro_estoque cobertura_dias', ['inventory_stock_movements.created_at'], /movimento.*estoque/isu],
  ['cmv_estornos', ['inventory_stock_movements.created_at'], /estorno ou a devolução/u],
  ['compras_pedidos_emitidos compras_valor_pedido', ['purchase_orders.approved_at'], /aprovado/u],
  ['compras_recebido compras_quantidade_recebida compras_recebimentos_quantidade', ['purchase_receipts.confirmed_at'], /entrada da mercadoria foi confirmad/u],
  ['compras_devolvido', ['purchase_returns.confirmed_at'], /devolução ao fornecedor foi confirmada/u],
  ['contratos_cancelados contratos_receita_recorrente_perdida', ['sales_contracts.ended_on'], /dia em que o contrato foi encerrado/u],
  ['contratos_faturado contratos_cobrancas_quantidade', ['sales_contract_billings.competence'], /mês da cobrança.*meses inteiros/isu],
  ['dre_receita_bruta', ['fin_ledger_entries.entry_date'], /competência.*mesmo que seja paga depois.*meses inteiros/isu],
  ['dre_resultado', ['fin_ledger_entries.entry_date'], /competência.*caixa.*meses inteiros/isu],
  ['dre_caixa_entradas', ['fin_ledger_entries.entry_date'], /data do recebimento.*cartão.*meses inteiros/isu],
  ['fluxo_entradas_realizadas operacional_recebido revenue_received', ['fin_ledger_entries.entry_date'], /data do recebimento.*cartão/isu],
  ['dre_caixa_saidas fluxo_saidas_realizadas', ['fin_ledger_entries.entry_date'], /data do pagamento/u],
  ['fluxo_previsto_entradas', ['fin_installments.due_date'], /previsto.*deve entrar.*vencimento.*dia útil/isu],
  ['fluxo_previsto_saidas', ['fin_installments.due_date'], /previsto.*deve sair.*vencimento.*dia útil/isu],
  ['pmr_dias', ['fin_settlements.paid_on'], /data do recebimento.*cartão/isu],
  ['pmp_dias', ['fin_settlements.paid_on'], /data do pagamento/u],
  ['inadimplencia_bp', ['fin_installments.due_date'], /último dia do período.*vencem/isu],
  ['contacts_created operacional_clientes_novos', ['parties.created_at'], /cadastrado no DZ23/u],
  ['operacional_oportunidades_ganhas', ['crm_opportunities.won_at'], /ganha/u],
  ['operacional_oportunidades_perdidas', ['crm_opportunities.lost_at'], /perdida/u],
  ['operacional_conversao_crm_bp', ['crm_opportunities.won_at', 'crm_opportunities.lost_at'], /ganha ou perdida/u],
  ['operacional_faturas_periodo', ['fin_settlements.paid_on', 'fin_documents.created_at'], /dia do pagamento.*título foi criado/isu],
  ['operacional_caixa_vendas operacional_caixa_vendas_quantidade', ['pos_sales.business_date'], /dia da venda.*chegou ao servidor/isu],
  ['titulos_valor titulos_quantidade', ['fin_documents.competence_date'], /data de competência.*dia a dia/isu],
  ['titulos_em_aberto', ['fin_documents.competence_date'], /data de competência.*dia a dia.*ainda falta receber ou pagar hoje/isu],
  ['estoque_quantidade estoque_valor', ['inventory_stock_movements.created_at'], END],
  ['saldo_contas', ['fin_ledger_entries.entry_date'], END],
  // A origem destas não repete a coluna da data: ela está na métrica de que saem.
  ['vendas_quantidade', [], SALE],
  ['ticket_medio', [], NET],
  ['total_cobrado impostos_cobrados_cliente', ['sales_documents.issue_date', 'pos_sales.business_date'], SALE],
  ['comissoes_previstas', ['commission_entries.sale_issue_date'], /data da venda.*gerou a comissão/isu],
  ['compras_recebido_liquido', [], /entrada da mercadoria.*devolução ao fornecedor/isu],
  ['margem_bruta_gerencial_bp', ['sales_documents.issue_date', 'pos_sales.business_date', 'inventory_stock_movements.created_at'], /cada parte usa a sua data.*dia da venda/isu],
  ['margem_mercadoria_bp', ['sales_documents.issue_date', 'pos_sales.business_date', 'inventory_stock_movements.created_at'], /cada parte usa a sua data.*dia da venda/isu],
  ['compras_em_aberto contratos_receita_recorrente_mensal contratos_ativos estoque_custo_medio_exibido', [], END],
  ['open_deals receivables_open tasks_open automations_configured saude_cliente_pontuacao operacional_clientes_cadastrados operacional_oportunidades_abertas '
    + 'operacional_funil_aberto operacional_tarefas_abertas operacional_tarefas_atrasadas operacional_produtos_ativos operacional_conversas_pendentes '
    + 'operacional_contas_a_receber_em_aberto operacional_contas_a_receber_vencidas operacional_tarefas_total operacional_tarefas_concluidas '
    + 'operacional_tarefas_alta_prioridade operacional_catalogo_itens operacional_catalogo_produtos operacional_catalogo_servicos operacional_conversas_total '
    + 'operacional_conversas_atrasadas operacional_conversas_resolvidas', [], NOW],
];
const CASES = DATES.flatMap(([keys, columns, text]) => keys.split(' ').map((key) => [key, columns, text] as const));

describe('F6-FIX-TEXTOS: período próprio de cada métrica', () => {
  it('toda métrica do catálogo tem o seu texto e a sua data conferida aqui; nenhuma sobra', () => {
    const catalog = METRIC_CATALOG.map((metric) => metric.key).sort();
    expect([...METRIC_PERIOD_KEYS].sort()).toEqual(catalog);
    expect(CASES.map(([key]) => key).sort()).toEqual(catalog);
  });

  it.each(CASES)('%s: o texto diz a data que a conta usa', (key, columns, text) => {
    const metric = metricOf(key);
    expect(metric.origin.columns).toEqual(expect.arrayContaining([...columns]));
    expect(metricPeriodText(key)).toMatch(text);
    // Retrato na posição; dia do fato nas outras. Uma não pode levar o texto da outra.
    if (metric.basis !== 'composta') expect(/^Retrato/u.test(metricPeriodText(key)!), key).toBe(metric.basis === 'posicao');
  });

  it('chave desconhecida (ou do próprio objeto) não tem texto: a tela usa o geral da base', () => {
    expect(metricPeriodText('nao_existe')).toBeUndefined();
    expect(metricPeriodText('constructor')).toBeUndefined();
  });
});

describe('F6-FIX-TEXTOS: avisos que a pessoa precisa para não decidir errado', () => {
  it.each(['revenue_received', 'operacional_recebido', 'fluxo_entradas_realizadas', 'dre_caixa_entradas'])('%s avisa do cartão ainda não repassado', (key) => {
    expect(metricOf(key).limitations).toContain(CARD_NOTE);
    expect(`${metricOf(key).formula} ${limitationsOf(key)}`).not.toMatch(/dinheiro que entrou|quando o dinheiro entrou/iu);
  });

  it('nenhuma métrica de recebimento (caixa, em dinheiro) fica sem o aviso do cartão', () => {
    const receipts = METRIC_CATALOG.filter((metric) => metric.basis === 'caixa' && metric.unit === 'centavos' && /receb|entradas/iu.test(metric.label) && !/previst/iu.test(metric.label));
    expect(receipts.map((metric) => metric.key).sort()).toEqual(['dre_caixa_entradas', 'fluxo_entradas_realizadas', 'operacional_recebido', 'revenue_received']);
    for (const metric of receipts) expect(metric.limitations, metric.key).toContain(CARD_NOTE);
  });

  it('PMR, saldo e resultado por caixa também avisam; o texto do aviso diz o que falta saber', () => {
    expect(metricOf('pmr_dias').limitations).toContain(PMR_CARD_NOTE);
    expect(metricOf('pmp_dias').limitations).not.toContain(PMR_CARD_NOTE);
    expect(metricOf('saldo_contas').limitations).toContain(CARD_BALANCE_NOTE);
    expect(limitationsOf('dre_resultado')).toContain(CARD_NOTE);
    expect(CARD_NOTE).toMatch(/cartão, vale, voucher ou link.*dia da venda.*repasse.*taxa.*conciliação/u);
  });

  it.each(['faturamento', 'faturamento_liquido_devolucoes', 'vendas_quantidade', 'ticket_medio', 'total_cobrado', 'operacional_caixa_vendas', 'operacional_caixa_vendas_quantidade',
    'vendas_itens_faturamento', 'vendas_itens_quantidade', 'dre_receita_bruta'])('%s avisa da venda feita sem internet', (key) => {
    expect(metricOf(key).limitations).toContain(OFFLINE_NOTE);
  });

  it('margem: o aviso de serviço e frete está na métrica e entre os avisos que a tela mostra abertos', () => {
    expect(metricOf('margem_bruta_gerencial_bp').limitations[0]).toBe(MARGIN_NOTE);
    expect(metricOf('margem_mercadoria_bp').limitations[0]).toBe(GOODS_MARGIN_NOTE);
    expect(METRIC_NOTICES).toEqual({ margem_bruta_gerencial_bp: MARGIN_NOTE, margem_mercadoria_bp: GOODS_MARGIN_NOTE });
    expect(MARGIN_NOTE).toMatch(/Margem da mercadoria/u);
  });

  it.each([
    ['inadimplencia_bp', /só conta como vencida depois do próximo dia útil/u],
    ['inadimplencia_bp', /as de antes continuam como foram fechadas/u],
    ['faturamento', /impostos.*taxa do cartão não são descontados/u],
    ['faturamento_liquido_devolucoes', /impostos.*continuam dentro/u],
    ['faturamento_liquido_devolucoes', /Nota de devolução cancelada deixa de descontar a partir do dia do cancelamento/u],
    ['ticket_medio', /Nota de devolução cancelada deixa de descontar a partir do dia do cancelamento/u],
    ['estoque_quantidade_movimentada', /contagem cega/u],
    ['estoque_valor_movimentado', /contagem cega/u],
    ['compras_recebimentos_quantidade', /"só os seus"/u],
    ['vendas_itens_faturamento', /"só os seus"/u],
    ['vendas_itens_quantidade', /"só os seus"/u],
    ['giro_estoque', /sem converter para o ano/u],
    ['giro_estoque', /aparece como 0/u],
    ['titulos_valor', /dia a dia/u],
    ['titulos_em_aberto', /dia a dia/u],
    ['titulos_quantidade', /dia a dia/u],
    ['contratos_cancelados', /pelo dia do encerramento/u],
    ['movimentacoes_estoque_total', /movimentos antigos sem depósito/u],
    ['margem_bruta_gerencial_bp', /cancelada em outro período/u],
    ['margem_mercadoria_bp', /ainda não conferida por contador/u],
    ['contacts_created', /importado/u],
  ] as const)('%s: %s', (key, text) => {
    expect(limitationsOf(key)).toMatch(text);
  });
});

/** Colunas que mostram UMA linha (um movimento, uma venda), não o número da métrica: nelas o nome curto é o certo. */
const LINE_COLUMNS = ['stock-movements.report.ts:estoque_valor_movimentado', 'operational-lists.report.ts:operacional_caixa_vendas'];
const REPORTS = fileURLToPath(new URL('../api/src/reports/', import.meta.url));

describe('F6-FIX-TEXTOS: um nome só para cada número', () => {
  it('as medidas do construtor têm o nome do catálogo', () => {
    const measures = REPORT_DATASETS.flatMap((dataset) => dataset.measures.map((measure) => [measure.metricKey, measure.label]));
    expect(measures.length).toBeGreaterThanOrEqual(12);
    expect(measures).toEqual(measures.map(([key]) => [key, metricOf(key!).label]));
  });

  it('as colunas da biblioteca têm o nome do catálogo (e com elas o CSV, a planilha e o PDF)', () => {
    const columns = readdirSync(`${REPORTS}library`).filter((name) => name.endsWith('.report.ts')).flatMap((name) =>
      [...readFileSync(`${REPORTS}library/${name}`, 'utf8').matchAll(/label: '([^']+)', kind: '\w+', metricKey: '(\w+)'/gu)].map(([, label, key]) => ({ name, label, key: key! })));
    expect(columns.length).toBeGreaterThanOrEqual(25);
    for (const { name, label, key } of columns) if (!LINE_COLUMNS.includes(`${name}:${key}`)) expect(label, `${name} ${key}`).toBe(metricOf(key).label);
  });

  it('o resumo e a conferência diária dele têm o nome do catálogo', () => {
    const summary = [...readFileSync(`${REPORTS}indicators/operational-summary.service.ts`, 'utf8').matchAll(/metricKey: '(\w+)', label: '([^']+)'/gu)].map(([, key, label]) => [key!, label]);
    const daily = [...readFileSync(`${REPORTS}reconciliation/raw-totals.reader.ts`, 'utf8').matchAll(/count\('(operacional_\w+)', '([^']+)'/gu)].map(([, key, label]) => [key!, label]);
    expect([summary.length, daily.length]).toEqual([26, 13]);
    for (const [key, label] of [...summary, ...daily]) expect(label, key).toBe(metricOf(key!).label);
  });
});
