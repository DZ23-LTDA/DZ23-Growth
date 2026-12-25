import type { MetricDefinition } from '../../../../../shared/src/report-metric.types.js';

/*
 * F6-C3 (REQ-F6-007, REQ-F6-024, REQ-F6-025, REQ-F6-034): métricas do relatório de contratos recorrentes
 * (`reports/library/contracts.report.ts`). Cada uma com UMA base de período, origem, fórmula, atualização e limitações
 * escritas (ADR-0009 §2.2 e §2.3).
 *
 * Semântica (GOAL §9; decisão R-F6-02 do coordenador): "Receita recorrente mensal" é POSIÇÃO no último dia do período
 * (o valor contratado que está valendo), nunca dinheiro que entrou no caixa ("Recebimento", outra métrica); a perdida é
 * da COMPETÊNCIA do encerramento; o faturado é a soma das cobranças geradas na competência (não é o recebido).
 *
 * Entra no catálogo pela junção (`reports/catalog/index.ts`): `import { CONTRACTS_METRICS } from './metrics/contratos.metrics.js';`
 * e `...CONTRACTS_METRICS,` dentro de `METRIC_CATALOG`.
 */

const CONTRACTS_VIEW: MetricDefinition['revealedBy'] = [{ resource: 'contracts', action: 'view' }];

const SCOPE = 'Contratos não têm unidade de negócio: soma a empresa inteira (ou só os contratos de quem vê, no perfil "só os seus" de contratos).';
const NOT_CASH = 'Não é dinheiro recebido: o que entrou no caixa está no financeiro (Recebimentos).';
const ACTIVE_AT = 'Ativo no último dia do período = contrato não rascunho, não excluído, com início e ativação até esse dia (no fuso da empresa), sem encerramento até esse dia e não suspenso nele.';
const SUSPENSION = 'Suspensão: vale a data da última suspensão do contrato suspenso; o histórico de suspensões já retomadas não é guardado, então contrato que hoje está ativo conta como ativo também nos dias em que esteve suspenso.';
const MONTHLY_FORMULA = 'Σ, por contrato ativo no último dia do período, do valor vigente da cobrança dividido pelos meses da periodicidade (mensal 1, '
  + 'bimestral 2, trimestral 3, semestral 6, anual 12), arredondado por contrato pela NBR 5891 (meio-par).';
const ANNUAL_EXAMPLE = 'Contrato anual entra mensalizado: R$ 1.000,00 por ano = R$ 83,33 por mês (100000 ÷ 12 = 8333,33 → 8333 centavos, NBR 5891); o mesmo vale para bimestral, trimestral e semestral.';
const VALUE_IN_FORCE = 'Valor vigente = itens do contrato (quantidade × preço − desconto da linha) − desconto do contrato, pelos mesmos totais da venda gerada; '
  + 'antes de um reajuste aplicado vale o valor de antes do reajuste (a partir da competência do reajuste, o novo).';
const ENDED = 'Encerrado = contrato com data de encerramento no período, por pedido de encerramento ou por atingir o fim previsto (o sistema não guarda o motivo).';

export const CONTRACTS_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'contratos_receita_recorrente_mensal',
    label: 'Receita recorrente mensal dos contratos',
    unit: 'centavos',
    basis: 'posicao',
    origin: {
      tables: ['sales_contracts', 'sales_contract_items', 'sales_contract_adjustments'],
      columns: ['sales_contracts.billing_frequency', 'sales_contracts.status', 'sales_contracts.start_date', 'sales_contracts.activated_at',
        'sales_contracts.suspended_at', 'sales_contracts.ended_on', 'sales_contract_items.quantity', 'sales_contract_items.unit_price',
        'sales_contract_items.discount_amount', 'sales_contract_adjustments.before_amount', 'sales_contract_adjustments.status'],
    },
    formula: MONTHLY_FORMULA,
    refresh: 'tempo_real_na_consulta',
    limitations: [ANNUAL_EXAMPLE, VALUE_IN_FORCE, ACTIVE_AT, SUSPENSION, NOT_CASH, SCOPE],
    revealedBy: CONTRACTS_VIEW,
    estimate: false,
    domain: 'contratos',
  },
  {
    key: 'contratos_ativos',
    label: 'Contratos ativos',
    unit: 'contagem',
    basis: 'posicao',
    origin: {
      tables: ['sales_contracts'],
      columns: ['sales_contracts.status', 'sales_contracts.start_date', 'sales_contracts.activated_at', 'sales_contracts.suspended_at', 'sales_contracts.ended_on',
        'sales_contracts.deleted_at'],
    },
    formula: 'Quantidade de contratos ativos no último dia do período, cada contrato contado uma vez.',
    refresh: 'tempo_real_na_consulta',
    limitations: [ACTIVE_AT, SUSPENSION, SCOPE],
    revealedBy: CONTRACTS_VIEW,
    estimate: false,
    domain: 'contratos',
  },
  {
    key: 'contratos_cancelados',
    label: 'Contratos encerrados no período',
    unit: 'contagem',
    basis: 'competencia',
    origin: { tables: ['sales_contracts'], columns: ['sales_contracts.status', 'sales_contracts.ended_on', 'sales_contracts.deleted_at'] },
    formula: 'Quantidade de contratos com data de encerramento dentro do período, do primeiro ao último dia.',
    refresh: 'tempo_real_na_consulta',
    limitations: [ENDED, 'Conta pelo dia do encerramento, não pelo mês inteiro.', 'Contrato excluído ou em rascunho não conta.', SCOPE],
    revealedBy: CONTRACTS_VIEW,
    estimate: false,
    domain: 'contratos',
  },
  {
    key: 'contratos_receita_recorrente_perdida',
    label: 'Receita recorrente mensal perdida',
    unit: 'centavos',
    basis: 'competencia',
    origin: {
      tables: ['sales_contracts', 'sales_contract_items', 'sales_contract_adjustments'],
      columns: ['sales_contracts.ended_on', 'sales_contracts.billing_frequency', 'sales_contract_items.quantity', 'sales_contract_items.unit_price',
        'sales_contract_items.discount_amount', 'sales_contract_adjustments.before_amount'],
    },
    formula: 'Σ, por contrato encerrado no período, da receita recorrente mensal que ele tinha no mês do encerramento (valor vigente ÷ meses da periodicidade, '
      + 'arredondado por contrato pela NBR 5891).',
    refresh: 'tempo_real_na_consulta',
    limitations: [ENDED, VALUE_IN_FORCE, NOT_CASH, SCOPE],
    revealedBy: CONTRACTS_VIEW,
    estimate: false,
    domain: 'contratos',
  },
  {
    key: 'contratos_faturado',
    label: 'Faturado dos contratos na competência',
    unit: 'centavos',
    basis: 'competencia',
    origin: {
      tables: ['sales_contract_billings', 'sales_contracts', 'fin_documents'],
      columns: ['sales_contract_billings.amount', 'sales_contract_billings.competence', 'sales_contract_billings.status', 'fin_documents.total_cents',
        'fin_documents.origin', 'fin_documents.origin_ref'],
    },
    formula: 'Σ valor das cobranças geradas dos contratos cuja competência (mês) está no período; cobrança cancelada não entra.',
    refresh: 'tempo_real_na_consulta',
    limitations: [
      'A competência vale pelo mês inteiro: o período conta todos os meses que toca (ex.: 01 a 21/12 conta a competência de dezembro inteira).',
      'Conferido com os títulos a receber de origem contrato (não cancelados) ligados às cobranças da competência, no bloco de conferência do relatório.',
      'Só aparece para quem vê contas a receber da empresa inteira (sem "só os seus" e sem centro de custo ou conta restritos); para os demais vem vazio (restrito).',
      NOT_CASH,
      SCOPE,
    ],
    revealedBy: [{ resource: 'finance_receivables', action: 'view' }],
    estimate: false,
    domain: 'contratos',
  },
]);
