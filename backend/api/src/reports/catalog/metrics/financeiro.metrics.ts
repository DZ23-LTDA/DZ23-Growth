import { CARD_BALANCE_NOTE, CARD_NOTE, OFFLINE_NOTE, SALE_TAXES_NOTE } from '../../../../../shared/src/report-metric-texts.js';
import type { MetricDefinition } from '../../../../../shared/src/report-metric.types.js';

/*
 * F6-C4 (REQ-F6-001, REQ-F6-002, REQ-F6-024; ADR-0009 §2.2 e §2.3; decisão R-F6-04 do coordenador): métricas da DRE
 * gerencial e do fluxo de caixa da biblioteca (`reports/library/dre.report.ts` e `cash-flow.report.ts`). Os números NÃO
 * são recalculados: saem do `DreService` (F3-B7) e do `CashFlowService` (F3-B6), os mesmos das telas do Financeiro.
 *
 * - "DRE gerencial" nunca é "contábil" (a demonstração contábil é da F8).
 * - `dre_receita_bruta` é só competência (R-F6-02: "Receita" não usa caixa); no caixa a DRE expõe as entradas e as saídas
 *   de caixa (`dre_caixa_entradas`, `dre_caixa_saidas`).
 * - `dre_resultado` aceita as bases competência e caixa (R-F6-04); o envelope informa a base usada em `metricBases`.
 * - O financeiro não tem unidade de negócio: as métricas somam a empresa inteira (ou o que o perfil vê de centro de custo
 *   e de conta) e dizem isso nas limitações.
 *
 * Entra no catálogo pela junção (`reports/catalog/index.ts`): `import { FINANCE_METRICS } from './metrics/financeiro.metrics.js';`
 * e `...FINANCE_METRICS,` dentro de `METRIC_CATALOG`.
 */

const DRE_REVEALED_BY: MetricDefinition['revealedBy'] = [{ resource: 'reports', action: 'view' }];
const CASH_FLOW_REVEALED_BY: MetricDefinition['revealedBy'] = [{ resource: 'bank_accounts', action: 'view' }];

const DRE_TABLES = ['fin_ledger_entries', 'fin_categories', 'fin_allocations', 'fin_dre_layouts', 'fin_dre_lines'];
const CASH_TABLES = ['fin_ledger_entries', 'fin_documents', 'fin_installments', 'fin_allocations', 'fin_bank_accounts'];
const PLANNED_TABLES = ['fin_installments', 'fin_documents', 'fin_allocations'];

const GERENCIAL = 'DRE gerencial, não contábil: não substitui a demonstração contábil, feita com plano de contas e partidas dobradas.';
const NO_UNIT = 'Sem unidade de negócio: o financeiro soma a empresa inteira ou os centros de custo e as contas que o seu perfil vê (aí o relatório vem marcado como parcial).';
const DRE_MONTHS = 'A DRE é por mês inteiro: o período começa no dia 1 e termina no último dia do mês (até 24 meses), como na tela do Financeiro.';
const DRE_SOURCE = 'Mesmo número da DRE do Financeiro: a mesma conta, com o mesmo perfil de acesso.';
const CASH_SOURCE = 'Mesmo número do fluxo de caixa do Financeiro: a mesma conta, com o mesmo perfil de acesso.';
const CASH_SCOPE = 'O que o perfil não vê (conta fora do escopo, centro de custo restrito, "só os seus" ou uma direção sem acesso) fica de fora e o relatório vem marcado como parcial.';

export const FINANCE_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'dre_receita_bruta',
    label: 'Receita bruta da DRE gerencial',
    unit: 'centavos',
    basis: 'competencia',
    origin: {
      tables: DRE_TABLES,
      columns: ['fin_ledger_entries.amount_cents', 'fin_ledger_entries.basis', 'fin_ledger_entries.entry_date', 'fin_categories.dre_group', 'fin_dre_lines.dre_groups'],
    },
    formula: 'Total da primeira linha do modelo de DRE escolhido que soma o grupo "receita bruta": Σ dos lançamentos de competência do razão financeiro nas categorias desse grupo, nos meses do período.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      GERENCIAL,
      'Só na base competência (quando o fato aconteceu); o que foi recebido é outra métrica (entradas de caixa da DRE).',
      OFFLINE_NOTE,
      'Modelo sem linha de receita bruta → o total vem sem valor (sem base), nunca 0.',
      'Em modelo de DRE personalizado, a categoria que tem linha própria sai da linha do grupo: o valor dela não entra neste total.',
      DRE_MONTHS,
      NO_UNIT,
      DRE_SOURCE,
    ],
    revealedBy: DRE_REVEALED_BY,
    estimate: false,
    domain: 'financeiro',
  },
  {
    key: 'dre_resultado',
    label: 'Resultado da DRE gerencial',
    unit: 'centavos',
    basis: 'competencia',
    allowedBases: ['competencia', 'caixa'],
    origin: {
      tables: [...DRE_TABLES, 'sales_documents', 'pos_sales', 'fiscal_documents', 'fiscal_document_origins', 'fiscal_tax_calculations', 'purchase_receipts', 'purchase_receipt_lines', 'purchase_returns'],
      columns: ['fin_ledger_entries.amount_cents', 'fin_ledger_entries.basis', 'fin_ledger_entries.entry_date', 'fin_categories.dre_group'],
    },
    formula: 'Linha de resultado do modelo de DRE (lucro líquido) mais a parte de resultado do "Não classificado": Σ do razão financeiro em todos os grupos menos Investimentos e Retiradas, na base escolhida (competência ou caixa). Por competência, menos também o ICMS, o PIS e a Cofins das notas de venda, sem o crédito das compras, ainda não lançados nas deduções.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      GERENCIAL,
      'Base escolhida na consulta (competência ou caixa); o relatório informa a base usada.',
      `Na base caixa: ${CARD_NOTE}`,
      SALE_TAXES_NOTE,
      'Investimentos e retiradas dos sócios ficam fora do resultado; transferência entre contas não tem categoria e fica fora da DRE.',
      'Conferido com a soma do razão financeiro no bloco de conferência do relatório.',
      DRE_MONTHS,
      NO_UNIT,
      DRE_SOURCE,
    ],
    revealedBy: DRE_REVEALED_BY,
    estimate: false,
    domain: 'financeiro',
  },
  {
    key: 'dre_caixa_entradas',
    label: 'Entradas de caixa da DRE gerencial',
    unit: 'centavos',
    basis: 'caixa',
    origin: {
      tables: DRE_TABLES,
      columns: ['fin_ledger_entries.amount_cents', 'fin_ledger_entries.basis', 'fin_ledger_entries.entry_date', 'fin_categories.kind', 'fin_categories.dre_group'],
    },
    formula: 'Na DRE por caixa: Σ dos lançamentos de caixa do razão financeiro nas categorias de receita que entram no resultado, nos meses do período (estorno abate).',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      GERENCIAL,
      'Só na base caixa (a data do recebimento registrada no financeiro); não é a receita por competência.',
      CARD_NOTE,
      'Investimentos, retiradas e transferências entre contas ficam fora.',
      DRE_MONTHS,
      NO_UNIT,
      DRE_SOURCE,
    ],
    revealedBy: DRE_REVEALED_BY,
    estimate: false,
    domain: 'financeiro',
  },
  {
    key: 'dre_caixa_saidas',
    label: 'Saídas de caixa da DRE gerencial',
    unit: 'centavos',
    basis: 'caixa',
    origin: {
      tables: DRE_TABLES,
      columns: ['fin_ledger_entries.amount_cents', 'fin_ledger_entries.basis', 'fin_ledger_entries.entry_date', 'fin_categories.kind', 'fin_categories.dre_group'],
    },
    formula: 'Na DRE por caixa: Σ (com o sinal trocado) dos lançamentos de caixa do razão financeiro nas categorias de despesa que entram no resultado, nos meses do período; entradas − saídas = resultado da DRE por caixa.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      GERENCIAL,
      'Só na base caixa (quando o dinheiro saiu).',
      'Investimentos, retiradas e transferências entre contas ficam fora.',
      DRE_MONTHS,
      NO_UNIT,
      DRE_SOURCE,
    ],
    revealedBy: DRE_REVEALED_BY,
    estimate: false,
    domain: 'financeiro',
  },
  {
    key: 'fluxo_entradas_realizadas',
    label: 'Entradas realizadas',
    unit: 'centavos',
    basis: 'caixa',
    origin: {
      tables: CASH_TABLES,
      columns: ['fin_ledger_entries.amount_cents', 'fin_ledger_entries.basis', 'fin_ledger_entries.entry_date', 'fin_ledger_entries.bank_account_id', 'fin_documents.direction'],
    },
    formula: 'Σ das linhas de caixa do razão financeiro no período, nas contas do relatório: títulos a receber (com o sinal do razão: estorno abate), lançamentos avulsos positivos e o líquido positivo das transferências.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      CARD_NOTE,
      'Transferência entre duas contas do relatório se anula; com uma conta filtrada, aparece como entrada ou saída.',
      CASH_SCOPE,
      NO_UNIT,
      CASH_SOURCE,
    ],
    revealedBy: CASH_FLOW_REVEALED_BY,
    estimate: false,
    domain: 'financeiro',
  },
  {
    key: 'fluxo_saidas_realizadas',
    label: 'Saídas realizadas',
    unit: 'centavos',
    basis: 'caixa',
    origin: {
      tables: CASH_TABLES,
      columns: ['fin_ledger_entries.amount_cents', 'fin_ledger_entries.basis', 'fin_ledger_entries.entry_date', 'fin_ledger_entries.bank_account_id', 'fin_documents.direction'],
    },
    formula: 'Σ (com o sinal trocado) das linhas de caixa do razão financeiro no período, nas contas do relatório: títulos a pagar, lançamentos avulsos negativos e o líquido negativo das transferências.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Transferência entre duas contas do relatório se anula; com uma conta filtrada, aparece como entrada ou saída.',
      CASH_SCOPE,
      NO_UNIT,
      CASH_SOURCE,
    ],
    revealedBy: CASH_FLOW_REVEALED_BY,
    estimate: false,
    domain: 'financeiro',
  },
  {
    key: 'fluxo_previsto_entradas',
    label: 'Entradas previstas',
    unit: 'centavos',
    basis: 'caixa',
    origin: {
      tables: PLANNED_TABLES,
      columns: ['fin_installments.amount_cents', 'fin_installments.paid_cents', 'fin_installments.due_date', 'fin_installments.status', 'fin_documents.direction'],
    },
    formula: 'Σ do valor em aberto (valor − pago) das parcelas a receber abertas ou parciais, pela data prevista do caixa: o vencimento ajustado ao próximo dia útil, dentro do período.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Parcela vencida antes de hoje (no dia da empresa) não entra no previsto: aparece como vencida na tela do fluxo de caixa do Financeiro.',
      'Parcela com conta esperada fora do escopo do perfil fica de fora; sem conta esperada, entra.',
      CASH_SCOPE,
      NO_UNIT,
      CASH_SOURCE,
    ],
    revealedBy: CASH_FLOW_REVEALED_BY,
    estimate: false,
    domain: 'financeiro',
  },
  {
    key: 'fluxo_previsto_saidas',
    label: 'Saídas previstas',
    unit: 'centavos',
    basis: 'caixa',
    origin: {
      tables: PLANNED_TABLES,
      columns: ['fin_installments.amount_cents', 'fin_installments.paid_cents', 'fin_installments.due_date', 'fin_installments.status', 'fin_documents.direction'],
    },
    formula: 'Σ do valor em aberto (valor − pago) das parcelas a pagar abertas ou parciais, pela data prevista do caixa: o vencimento ajustado ao próximo dia útil, dentro do período.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Parcela vencida antes de hoje (no dia da empresa) não entra no previsto: aparece como vencida na tela do fluxo de caixa do Financeiro.',
      'Parcela com conta esperada fora do escopo do perfil fica de fora; sem conta esperada, entra.',
      CASH_SCOPE,
      NO_UNIT,
      CASH_SOURCE,
    ],
    revealedBy: CASH_FLOW_REVEALED_BY,
    estimate: false,
    domain: 'financeiro',
  },
  {
    key: 'saldo_contas',
    label: 'Saldo final realizado',
    unit: 'centavos',
    basis: 'posicao',
    origin: {
      tables: ['fin_bank_accounts', 'fin_ledger_entries', 'fin_documents', 'fin_installments', 'fin_allocations'],
      columns: ['fin_bank_accounts.opening_balance_cents', 'fin_bank_accounts.opening_date', 'fin_ledger_entries.amount_cents', 'fin_ledger_entries.entry_date'],
    },
    formula: 'Posição no último dia do período: saldo inicial das contas já abertas + Σ das linhas de caixa visíveis do razão financeiro até essa data (o saldo final realizado do fluxo de caixa).',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'Só o realizado: o previsto não entra no saldo (o saldo projetado aparece por período nas linhas do relatório).',
      CARD_BALANCE_NOTE,
      'Conta aberta depois do fim do período não entra; conta aberta dentro do período entra a partir da data de abertura.',
      CASH_SCOPE,
      NO_UNIT,
      CASH_SOURCE,
    ],
    revealedBy: CASH_FLOW_REVEALED_BY,
    estimate: false,
    domain: 'financeiro',
  },
]);
