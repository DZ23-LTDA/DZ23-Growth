/**
 * Totais dos relatórios da biblioteca que não são coluna nem métrica do catálogo: rótulo e tipo. UMA tabela para o PDF (servidor) e para a
 * tela. Sem ela a tela mostrava o nome técnico e o dinheiro como número inteiro ("faturamentoVendasCents 5.000" em vez de R$ 50,00).
 */
export type ReportTotalKind = 'centavos' | 'milesimos' | 'inteiro' | 'pontos_base';
export interface ReportTotalInfo { label: string; kind: ReportTotalKind }

export const EXTRA_REPORT_TOTALS: ReadonlyMap<string, ReportTotalInfo> = new Map([
  ['totalCobradoCents', { label: 'Total cobrado nas vendas', kind: 'centavos' }],
  ['ticketMedioCents', { label: 'Ticket médio', kind: 'centavos' }],
  ['faturamentoVendasCents', { label: 'Faturamento (canal vendas)', kind: 'centavos' }],
  ['vendasVendas', { label: 'Quantidade de vendas (canal vendas)', kind: 'inteiro' }],
  ['faturamentoPdvCents', { label: 'Faturamento (canal PDV)', kind: 'centavos' }],
  ['vendasPdv', { label: 'Quantidade de vendas (canal PDV)', kind: 'inteiro' }],
  ['estoqueQuantidadeMilli', { label: 'Quantidade em estoque', kind: 'milesimos' }],
  ['estoqueValorCents', { label: 'Valor do estoque', kind: 'centavos' }],
]);

/** Total sem rótulo cadastrado: aparece com a chave (melhor um nome técnico do que esconder um número), mas no tipo que o sufixo diz. */
export function extraReportTotal(key: string): ReportTotalInfo {
  const kind = key.endsWith('Cents') ? 'centavos' : key.endsWith('Milli') ? 'milesimos' : key.endsWith('Bp') ? 'pontos_base' : 'inteiro';
  return EXTRA_REPORT_TOTALS.get(key) ?? { label: key, kind };
}