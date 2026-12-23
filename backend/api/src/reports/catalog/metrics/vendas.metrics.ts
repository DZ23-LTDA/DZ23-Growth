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

const CHANNELS = 'Canal Vendas: vendas confirmadas de Vendas pela data de emissão, sem as vendas do PDV espelhadas (origem pdv). '
  + 'Canal PDV: vendas concluídas do caixa (PDV v2) pelo dia da venda no fuso da empresa (regra do relatório do caixa). '
  + 'A venda do PDV espelhada em Vendas conta UMA vez, no canal PDV.';
const NO_UNIT = 'Vendas de Vendas não têm unidade de negócio (somam a empresa inteira); as do caixa respeitam a unidade de quem vê (sem unidade sempre; com unidade, só as suas; o dono vê todas).';
const ACCESS = 'Respeita o "só os seus" de cada canal (Vendas: o dono da venda; caixa: quem abriu o turno). Sem acesso ao caixa (pos.view), o canal PDV fica restrito e o total é só do canal Vendas.';
const COMPANY = 'Relatório da empresa ativa; outras empresas do grupo ficam de fora.';

export const SALES_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'faturamento',
    label: 'Faturamento',
    unit: 'centavos',
    basis: 'emissao',
    origin: {
      tables: ['sales_documents', 'pos_sales'],
      columns: ['sales_documents.total', 'sales_documents.issue_date', 'sales_documents.status', 'sales_documents.origin', 'pos_sales.total_cents', 'pos_sales.business_date', 'pos_sales.status'],
    },
    formula: 'Σ total das vendas confirmadas de Vendas (líquido de desconto, com frete e outros custos, como o relatório de vendas da F2) sem as vendas do PDV espelhadas + Σ total das vendas concluídas do caixa, no período.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      CHANNELS,
      'Venda cancelada não entra (nem a de Vendas, nem a do caixa); orçamento e pedido não são venda.',
      'O total de cada venda de Vendas é o do relatório da F2 (itens − desconto + frete + outros custos); o do caixa é o total cobrado (sem troco).',
      NO_UNIT,
      ACCESS,
      COMPANY,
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
    limitations: [CHANNELS, 'Venda cancelada não conta.', NO_UNIT, ACCESS, COMPANY],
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
      tables: ['sales_documents', 'pos_sales'],
      columns: ['sales_documents.total', 'sales_documents.status', 'pos_sales.total_cents', 'pos_sales.status'],
    },
    formula: 'Faturamento ÷ quantidade de vendas não canceladas do período, arredondado ao centavo por NBR 5891 (meio-par). Sem venda no período: vazio ("sem base"), nunca 0 inventado.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Divide pelo número de vendas válidas (canceladas fora do numerador e do denominador).',
      CHANNELS,
      ACCESS,
      COMPANY,
    ],
    revealedBy: REVEALED_BY,
    estimate: false,
    domain: 'vendas',
  },
]);
