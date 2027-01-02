import { OFFLINE_NOTE } from '../../../../../shared/src/report-metric-texts.js';

import type { MetricDefinition } from '../../../../../shared/src/report-metric.types.js';

/*
 * PEND-231: nome e definição do imposto cobrado do cliente e da comissão, que apareciam nas telas sem estar no catálogo. Só definição: o
 * imposto é a diferença entre dois totais do relatório de vendas e a comissão é o total "previsto" da tela de comissões; nada é recalculado.
 */
export const TAX_AND_COMMISSION_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'impostos_cobrados_cliente',
    label: 'Impostos cobrados do cliente',
    unit: 'centavos',
    basis: 'emissao',
    origin: {
      tables: ['sales_documents', 'pos_sales', 'fiscal_price_compositions'],
      columns: ['sales_documents.issue_date', 'pos_sales.business_date', 'fiscal_price_compositions.cbs_cents', 'fiscal_price_compositions.ibs_cents', 'fiscal_price_compositions.other_on_top_cents'],
    },
    formula: 'Total cobrado nas vendas − Faturamento do mesmo período: Σ de CBS, IBS, IPI e ICMS-ST gravados na conta de cada venda.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Não é o imposto que a empresa vai pagar: os créditos das compras, o ICMS, o ISS, o PIS, a COFINS e a guia do Simples não entram aqui.',
      'Só entra a venda que gravou a separação dos impostos (CBS e IBS, só depois que a cobrança dos dois começa). As outras contam zero.',
      'As devoluções não são descontadas, como no Total cobrado.',
      OFFLINE_NOTE,
      'Relatório da empresa ativa; outras empresas do grupo ficam de fora.',
    ],
    revealedBy: [{ resource: 'sales', action: 'view' }, { resource: 'pos', action: 'view' }],
    estimate: false,
    domain: 'vendas',
  },
  {
    key: 'comissoes_previstas',
    label: 'Comissões previstas',
    unit: 'centavos',
    basis: 'emissao',
    origin: {
      tables: ['commission_entries'],
      columns: ['commission_entries.amount', 'commission_entries.kind', 'commission_entries.status', 'commission_entries.sale_issue_date'],
    },
    formula: 'Σ das comissões das vendas emitidas no período, sem as estornadas. É o "Previsto" da tela de comissões.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Não é o que já pode ser pago: a comissão liberada depende da regra do vendedor e do que o cliente já pagou, e aparece à parte na tela de comissões.',
      'Conta pela data de emissão da venda, não pela data do pagamento ao vendedor.',
      'Venda sem vendedor ou sem regra de comissão não gera valor. A comissão da venda cancelada sai do previsto.',
      'Respeita o "só os seus": o vendedor vê só as próprias comissões.',
      'Empresa ativa; outras empresas do grupo ficam de fora.',
    ],
    revealedBy: [{ resource: 'commissions', action: 'view' }],
    estimate: false,
    domain: 'vendas',
  },
]);