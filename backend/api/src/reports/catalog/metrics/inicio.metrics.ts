import { CARD_NOTE } from '../../../../../shared/src/report-metric-texts.js';
import type { MetricDefinition } from '../../../../../shared/src/report-metric.types.js';

/*
 * F6-I2 (REQ-F6-040, REQ-F6-038; ADR-0009 §2.11): as seis métricas que o Início já calcula no servidor
 * (`dashboard/dashboard.service.ts`, `GET /api/dashboard/summary`), com a MESMA chave do contrato, agora com origem, fórmula
 * e limitações escritas. O rótulo diz "(Início)" porque o resumo operacional (I1) tem métricas parecidas com período e
 * regras próprias, e o rótulo é único no catálogo. `contacts_created` é "Novos clientes" na tela, no CSV e aqui (R-F6-84 c).
 *
 * Correção de rótulo: `revenue_received` é dinheiro que ENTROU (caixa) → "Recebido", nunca "Receita" (GOAL §9, R-F6-02).
 *
 * `CUSTOMER_HEALTH_METRICS`: a pontuação da saúde do cliente (`reports/indicators/customer-health.service.ts`), estimativa.
 *
 * Junção (`reports/catalog/index.ts`): `import { CUSTOMER_HEALTH_METRICS, INICIO_METRICS } from './metrics/inicio.metrics.js';`
 * e `...INICIO_METRICS, ...CUSTOMER_HEALTH_METRICS,` dentro de `METRIC_CATALOG`.
 */

const COMPANY = 'Resumo da empresa ativa; outras empresas do grupo ficam de fora.';
const NO_UNIT = 'A fonte não tem unidade de negócio: o número é da empresa inteira, mesmo para quem só vê uma unidade.';
const NO_DEMO = 'Registros de demonstração e apagados não entram.';
const NOW_ONLY = 'Posição na hora da consulta: não depende do período escolhido no Início e não tem comparação com o período anterior.';
const PERIOD = 'O período é o escolhido no Início (até 366 dias), comparado com o período anterior de mesma duração.';
const LARGE = 'Acima de 10.000 registros o Início mostra "indisponível" em vez de um número cortado.';
const IN_REAIS = 'A conta é feita em centavos inteiros; o Início mostra em reais.';
const FINANCE_ACCESS = 'Respeita o acesso de quem vê: "só os seus", centro de custo e conta bancária.';
const LIVE: MetricDefinition['refresh'] = 'tempo_real_na_consulta';
const OWN = (what: string) => `Com "só os seus", conta só ${what}.`;

export const INICIO_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'contacts_created',
    label: 'Novos clientes',
    unit: 'contagem',
    basis: 'emissao',
    origin: { tables: ['parties'], columns: ['parties.roles', 'parties.created_at', 'parties.is_demo', 'parties.owner_id'] },
    formula: 'Quantidade de pessoas com o papel cliente cadastradas no período (pela data de cadastro, a emissão do cadastro).',
    refresh: LIVE,
    limitations: ['Só clientes: fornecedores e outros contatos não contam.', 'Cliente importado conta pela data em que entrou no DZ23, não pela data do sistema antigo.', PERIOD, LARGE, NO_DEMO, OWN('os clientes de que a pessoa é dona'), NO_UNIT, COMPANY],
    revealedBy: [{ resource: 'customers', action: 'view' }],
    estimate: false,
    domain: 'inicio',
  },
  {
    key: 'open_deals',
    label: 'Oportunidades abertas (Início)',
    unit: 'contagem',
    basis: 'posicao',
    origin: { tables: ['crm_opportunities'], columns: ['crm_opportunities.status', 'crm_opportunities.is_demo', 'crm_opportunities.owner_id'] },
    formula: 'Quantidade de oportunidades do funil com situação "aberta" na hora da consulta.',
    refresh: LIVE,
    limitations: [NOW_ONLY, LARGE, NO_DEMO, OWN('as oportunidades de que a pessoa é dona'), NO_UNIT, COMPANY],
    revealedBy: [{ resource: 'sales', action: 'view' }],
    estimate: false,
    domain: 'inicio',
  },
  {
    key: 'revenue_received',
    label: 'Recebido (Início)',
    unit: 'centavos',
    basis: 'caixa',
    origin: { tables: ['fin_ledger_entries', 'fin_documents', 'fin_installments', 'fin_allocations'], columns: ['fin_ledger_entries.amount_cents', 'fin_ledger_entries.entry_date', 'fin_ledger_entries.basis', 'fin_documents.direction'] },
    formula: 'Σ das linhas de caixa do razão dos títulos a receber no período (baixas − estornos, com multa e juros), pela data do lançamento.',
    refresh: LIVE,
    limitations: ['É o recebimento registrado no financeiro (caixa): não é receita da DRE (competência), faturamento nem lucro.', CARD_NOTE, PERIOD, IN_REAIS, FINANCE_ACCESS, NO_UNIT, COMPANY],
    revealedBy: [{ resource: 'finance_receivables', action: 'view' }],
    estimate: false,
    domain: 'inicio',
  },
  {
    key: 'receivables_open',
    label: 'Contas a receber em aberto (Início)',
    unit: 'centavos',
    basis: 'posicao',
    origin: { tables: ['fin_installments', 'fin_documents'], columns: ['fin_installments.amount_cents', 'fin_installments.paid_cents', 'fin_installments.status', 'fin_documents.direction'] },
    formula: 'Σ (valor − pago) das parcelas a receber abertas ou parciais na hora da consulta, vencidas inclusive.',
    refresh: LIVE,
    limitations: [NOW_ONLY, IN_REAIS, FINANCE_ACCESS, NO_UNIT, COMPANY],
    revealedBy: [{ resource: 'finance_receivables', action: 'view' }],
    estimate: false,
    domain: 'inicio',
  },
  {
    key: 'tasks_open',
    label: 'Tarefas abertas (Início)',
    unit: 'contagem',
    basis: 'posicao',
    origin: { tables: ['workspace_records'], columns: ['workspace_records.resource', 'workspace_records.data', 'workspace_records.deleted_at'] },
    formula: 'Quantidade de tarefas cuja situação não é concluída nem fechada, na hora da consulta.',
    refresh: LIVE,
    limitations: [NOW_ONLY, NO_DEMO, OWN('as tarefas de que a pessoa é dona'), NO_UNIT, COMPANY],
    revealedBy: [{ resource: 'tasks', action: 'view' }],
    estimate: false,
    domain: 'inicio',
  },
  {
    key: 'automations_configured',
    label: 'Automações configuradas (Início)',
    unit: 'contagem',
    basis: 'posicao',
    origin: { tables: ['workspace_records'], columns: ['workspace_records.resource', 'workspace_records.data', 'workspace_records.deleted_at'] },
    formula: 'Quantidade de automações cadastradas (regras) na hora da consulta, ligadas ou desligadas.',
    refresh: LIVE,
    limitations: ['Conta só o cadastro: execuções, histórico de auditoria e recibos de evento ficam fora. Automação desligada ou que nunca rodou também entra.', NOW_ONLY, NO_DEMO, NO_UNIT, COMPANY],
    revealedBy: [{ resource: 'settings', action: 'view' }],
    estimate: false,
    domain: 'inicio',
  },
]);

export const CUSTOMER_HEALTH_METRICS: readonly MetricDefinition[] = Object.freeze<MetricDefinition[]>([
  {
    key: 'saude_cliente_pontuacao',
    label: 'Saúde do cliente (pontuação de 0 a 100)',
    unit: 'contagem',
    basis: 'posicao',
    origin: {
      tables: ['parties', 'crm_opportunities', 'crm_stages', 'fin_installments', 'fin_documents', 'inbox_conversations', 'inbox_contacts', 'party_contacts', 'workspace_records'],
      columns: ['parties.created_at', 'parties.phone', 'parties.mobile', 'party_contacts.phone', 'crm_opportunities.party_id', 'crm_opportunities.status', 'crm_stages.kind', 'inbox_conversations.status', 'inbox_conversations.updated_at',
        'inbox_conversations.first_response_due_at', 'inbox_conversations.resolution_due_at', 'inbox_contacts.external_id', 'inbox_contacts.phone', 'fin_installments.status', 'fin_installments.due_date', 'fin_documents.party_id', 'workspace_records.data', 'workspace_records.updated_at'],
    },
    formula: 'Σ (fator × peso da empresa) ÷ Σ pesos, arredondado pela NBR 5891. Fatores de 0 a 100: engajamento (40 + 25 conversa em 30 dias + 20 negócio no funil + 15 negócio ganho), '
      + 'financeiro (80 − 25 por parcela vencida + 5 por paga, até 20), atendimento (85 − 30 por conversa aberta fora do prazo − 5 por conversa aberta além da segunda) e '
      + 'recência (100 − 2 por dia desde a última conversa ou, sem conversa, 90 − 0,5 por dia desde o cadastro; menos 10 por tarefa atrasada). O ajuste manual da empresa vale no lugar da conta.',
    refresh: LIVE,
    limitations: [
      'Estimativa. Atendimento medido pelo prazo de resposta das conversas; o DZ23 não tem NPS.',
      'Fator sem dado vale 50 (neutro).',
      'É uma pontuação, não uma quantidade nem um percentual, e não prevê cancelamento nem inadimplência.',
      'Só contam conversas e tarefas ligadas ao cadastro do cliente. A conversa da caixa de entrada é do cliente quando o telefone é idêntico e está em um cadastro só; na dúvida, ela não conta nem tira ponto.',
      'O fator financeiro só entra para quem vê todas as contas a receber; para os demais vale 50 (neutro).',
      NO_DEMO, NO_UNIT, COMPANY,
    ],
    revealedBy: [{ resource: 'customers', action: 'view' }],
    estimate: true,
    domain: 'indicadores',
  },
]);
