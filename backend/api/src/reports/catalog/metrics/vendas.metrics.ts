import { OFFLINE_NOTE } from '../../../../../shared/src/report-metric-texts.js';
import type { MetricDefinition } from '../../../../../shared/src/report-metric.types.js';

/*
 * F6-C5 (REQ-F6-003, REQ-F6-024, REQ-F6-034): métricas do relatório de VENDAS CONSOLIDADAS POR CANAL
 * (`reports/library/sales.report.ts`). Cada uma com UMA base de período, origem, fórmula, atualização e limitações escritas
 * (ADR-0009 §2.2 e §2.3). Faturamento NÃO é receita (DRE, competência) nem recebido (caixa): é venda confirmada pela data
 * de emissão (GOAL §9).
 *
 * Regra de contagem única (plano C5): a venda do PDV também vira um documento em Vendas (origem `pdv`,
 * `pos/pos-sales.bridge.ts`); no consolidado ela entra UMA vez, no canal PDV (lida do caixa), e o canal Vendas exclui os
 * espelhos (`salesBaseExcludingMirrors`).
 *
 * Entra no catálogo pela junção (`reports/catalog/index.ts`): `import { SALES_METRICS } from './metrics/vendas.metrics.js';`
 * e `...SALES_METRICS,` dentro de `METRIC_CATALOG`.
 */

const REVEALED_BY: MetricDefinition['revealedBy'] = [{ resource: 'sales', action: 'view' }, { resource: 'pos', action: 'view' }];

const CHANNELS = 'Canal Vendas: vendas confirmadas de Vendas pela data de emissão, sem as vendas do PDV espelhadas. '
  + 'Canal PDV: vendas concluídas do caixa (PDV) pelo dia da venda no fuso da empresa (regra do relatório do caixa). '
  + 'A venda do PDV espelhada em Vendas conta UMA vez, no canal PDV.';
const NO_UNIT = 'Vendas de Vendas não têm unidade de negócio (somam a empresa inteira); as do caixa respeitam a unidade de quem vê (sem unidade sempre; com unidade, só as suas; o dono vê todas).';
const ACCESS = 'Respeita o "só os seus" de cada canal (Vendas: o dono da venda; caixa: quem abriu o turno). Sem acesso ao caixa, o canal PDV fica restrito e o total é só do canal Vendas.';
const NO_COLLECTED = 'CBS, IBS, IPI e ICMS-ST cobrados do cliente são repassados e ficam fora do faturamento, dentro ou por fora do preço, como na DRE. Vale para as vendas que gravaram essa separação (CBS e IBS, só depois que a cobrança dos dois começa); as outras ficam pelo total. O Total cobrado mostra o valor com eles.';
const COMPANY = 'Relatório da empresa ativa; outras empresas do grupo ficam de fora.';
// FIX-REV-A (R-F6-61): devolução de venda, pela mesma linha do razão financeiro que a DRE por competência deduz.
const RETURN_TABLES = ['fin_ledger_entries', 'fin_settlements', 'fin_documents', 'fin_categories', 'fiscal_documents', 'fiscal_document_origins', 'fiscal_tax_calculations'] as const;
const RETURN_COLUMNS = ['fin_ledger_entries.amount_cents', 'fin_ledger_entries.entry_date', 'fin_ledger_entries.basis', 'fin_settlements.source', 'fin_settlements.source_ref',
  'fin_documents.origin', 'fin_documents.origin_ref', 'fin_categories.system_key', 'fiscal_tax_calculations.result', 'fiscal_documents.payable_cents', 'fiscal_documents.referenced_document_id', 'fiscal_document_origins.sales_document_id', 'fiscal_document_origins.pos_sale_id'] as const;
const RETURN_DAY = 'Devolução conta no dia em que a nota de devolução foi lançada no financeiro (a base da DRE por competência), mesmo quando a venda é de outro período.';
const RETURN_SCOPE = 'Só entra a devolução feita por nota de devolução de uma venda registrada aqui: dinheiro devolvido sem nota, ou nota avulsa sem venda, não aparece.';
const RETURN_ONCE = 'Venda cancelada e estorno do caixa já ficam fora do faturamento e não são descontados de novo; a devolução de uma venda cancelada depois também não.';
const RETURN_CANCELLED = 'Nota de devolução cancelada deixa de descontar a partir do dia do cancelamento, pelo que foi desfeito no financeiro: o mês da devolução não muda. O que o cliente já tinha usado do crédito continua descontado e aparece nas pendências do financeiro.';

export const SALES_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'faturamento',
    label: 'Faturamento',
    unit: 'centavos',
    basis: 'emissao',
    origin: {
      tables: ['sales_documents', 'pos_sales', 'fiscal_price_compositions'],
      columns: ['sales_documents.total', 'fiscal_price_compositions.net_cents', 'sales_documents.issue_date', 'sales_documents.status', 'sales_documents.origin', 'pos_sales.total_cents', 'pos_sales.business_date', 'pos_sales.status'],
    },
    formula: 'Σ total das vendas confirmadas de Vendas (líquido de desconto, com frete e outros custos, como o relatório de vendas) sem as vendas do PDV espelhadas + Σ total das vendas concluídas do caixa, no período, menos CBS, IBS, IPI e ICMS-ST cobrados do cliente (pela composição de preço gravada na venda).',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      CHANNELS,
      OFFLINE_NOTE,
      NO_COLLECTED,
      'Os outros impostos da venda e a taxa do cartão não são descontados: este valor não é o que sobra para a empresa.',
      'É o faturamento bruto: a devolução aparece à parte (Devoluções de vendas) e é descontada no Faturamento líquido de devoluções.',
      'Venda cancelada não entra (nem a de Vendas, nem a do caixa); orçamento e pedido não são venda.',
      'O total de cada venda de Vendas é o do relatório de vendas (itens − desconto + frete + outros custos) e o do caixa é o total cobrado (sem troco), os dois sem os impostos cobrados do cliente.',
      NO_UNIT,
      ACCESS,
      COMPANY,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'vendas',
  },
  {
    key: 'total_cobrado',
    label: 'Total cobrado nas vendas',
    unit: 'centavos',
    basis: 'emissao',
    origin: {
      tables: ['sales_documents', 'pos_sales'],
      columns: ['sales_documents.total', 'sales_documents.issue_date', 'sales_documents.status', 'sales_documents.origin', 'pos_sales.total_cents', 'pos_sales.business_date', 'pos_sales.status'],
    },
    formula: 'Σ do que o cliente paga nas vendas do período, com CBS, IBS, IPI e ICMS-ST: total das vendas confirmadas de Vendas, sem as vendas do PDV espelhadas, + total das vendas concluídas do caixa.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      CHANNELS, OFFLINE_NOTE,
      'Não é dinheiro recebido (a venda pode ser a prazo) nem receita da empresa: os impostos cobrados do cliente estão dentro e são repassados.',
      'Sem CBS, IBS, IPI nem ICMS-ST cobrados à parte, é igual ao faturamento.',
      'Venda cancelada não entra; as devoluções não são descontadas.',
      NO_UNIT, ACCESS, COMPANY,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'vendas',
  },
  {
    key: 'devolucoes_vendas',
    label: 'Devoluções de vendas',
    unit: 'centavos',
    basis: 'emissao',
    origin: { tables: [...RETURN_TABLES, 'sales_documents', 'pos_sales'], columns: [...RETURN_COLUMNS, 'sales_documents.status', 'pos_sales.status'] },
    formula: 'Σ das deduções que as notas de devolução de venda lançaram no razão financeiro por competência no período: abatimento do título aberto + crédito ao cliente, com o sinal trocado e sem CBS, IBS, IPI e ICMS-ST que tinham sido cobrados à parte da receita.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      RETURN_DAY, RETURN_SCOPE, RETURN_ONCE, RETURN_CANCELLED,
      'A devolução fica no canal, no vendedor e no cliente da venda original; por item só aparece no total, porque não é lançada com o valor de cada item.',
      'Não mexe no estoque: a volta da mercadoria é outro registro, e o CMV só diminui com ele.',
      NO_UNIT, ACCESS, COMPANY,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'vendas',
  },
  {
    key: 'faturamento_liquido_devolucoes',
    label: 'Faturamento líquido de devoluções',
    unit: 'centavos',
    basis: 'emissao',
    origin: {
      tables: ['sales_documents', 'pos_sales', 'fiscal_price_compositions', ...RETURN_TABLES],
      columns: ['sales_documents.total', 'fiscal_price_compositions.net_cents', 'sales_documents.issue_date', 'pos_sales.total_cents', 'pos_sales.business_date', ...RETURN_COLUMNS],
    },
    formula: 'Faturamento do período − devoluções de vendas do período. Pode ficar negativo quando as devoluções de vendas antigas passam das vendas do período.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      RETURN_DAY, RETURN_SCOPE, RETURN_ONCE, RETURN_CANCELLED, CHANNELS, OFFLINE_NOTE,
      NO_COLLECTED,
      '"Líquido" aqui quer dizer só sem as devoluções: os outros impostos da venda e a taxa do cartão continuam dentro do valor.',
      NO_UNIT, ACCESS, COMPANY,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'vendas',
  },
  {
    key: 'vendas_quantidade',
    label: 'Quantidade de vendas',
    unit: 'contagem',
    basis: 'emissao',
    origin: {
      tables: ['sales_documents', 'pos_sales'],
      columns: ['sales_documents.id', 'sales_documents.status', 'sales_documents.origin', 'pos_sales.id', 'pos_sales.status'],
    },
    formula: 'Quantidade de vendas confirmadas de Vendas (sem os espelhos do PDV) + quantidade de vendas concluídas do caixa, no período; cada venda contada uma vez.',
    refresh: 'tempo_real_na_consulta',
    limitations: [CHANNELS, OFFLINE_NOTE, 'Venda cancelada não conta.', NO_UNIT, ACCESS, COMPANY],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'vendas',
  },
  {
    key: 'ticket_medio',
    label: 'Ticket médio',
    unit: 'centavos',
    basis: 'emissao',
    origin: {
      tables: ['sales_documents', 'pos_sales', 'fiscal_price_compositions', ...RETURN_TABLES],
      columns: ['sales_documents.total', 'fiscal_price_compositions.net_cents', 'sales_documents.status', 'pos_sales.total_cents', 'pos_sales.status', ...RETURN_COLUMNS],
    },
    formula: 'Faturamento líquido de devoluções ÷ quantidade de vendas não canceladas do período, arredondado ao centavo por NBR 5891 (meio-par). Sem venda no período: vazio ("sem base"), nunca 0 inventado.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Usa o faturamento líquido: as devoluções do período saem do numerador, mas a venda devolvida continua contando no número de vendas.',
      'Divide pelo número de vendas válidas (canceladas fora do numerador e do denominador).',
      RETURN_DAY,
      RETURN_SCOPE,
      RETURN_CANCELLED,
      CHANNELS,
      OFFLINE_NOTE,
      ACCESS,
      COMPANY,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'vendas',
  },
]);
