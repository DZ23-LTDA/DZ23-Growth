import type { FinanceDirection } from '../finance/ledger/ledger.types.js';
import type { WorkspaceRecordResource } from '../workspace-records/index.js';

/**
 * F2-I2: os datasets comerciais do Início vêm do domínio novo, não de `workspace_records`:
 * `customers` (pessoas com papel cliente), `opportunities` (funil) e `sales` (vendas confirmadas, C8).
 * Os demais continuam sendo recursos de registro.
 */
export const dashboardCommercialResources = ['customers', 'opportunities', 'sales'] as const;
/**
 * F3-C4: o dataset `finance` do Início vem do RAZÃO (`fin_ledger_entries` de caixa, `fin_settlements` e
 * `fin_installments`), com a visibilidade da API de títulos (B5) — nunca de `workspace_records`. O nome
 * do dataset continua `finance` (contrato da tela).
 */
export const dashboardLedgerResources = ['finance'] as const;
export const dashboardWorkspaceResources = ['tasks', 'automations', 'whatsapp', 'modules'] as const satisfies readonly WorkspaceRecordResource[];
export const dashboardResources = [...dashboardCommercialResources, ...dashboardLedgerResources, ...dashboardWorkspaceResources] as const;

export type DashboardCommercialResource = typeof dashboardCommercialResources[number];
export type DashboardLedgerResource = typeof dashboardLedgerResources[number];
export type DashboardWorkspaceResource = typeof dashboardWorkspaceResources[number];
export type DashboardResource = typeof dashboardResources[number];

export function isDashboardCommercialResource(resource: DashboardResource): resource is DashboardCommercialResource {
  return (dashboardCommercialResources as readonly string[]).includes(resource);
}

export function isDashboardLedgerResource(resource: DashboardResource): resource is DashboardLedgerResource {
  return (dashboardLedgerResources as readonly string[]).includes(resource);
}

/**
 * F3-C4: o que o painel lê do razão para um perfil, em CENTAVOS (convertidos para reais só no fim).
 * Datas `AAAA-MM-DD` (o dia do fuso do painel para o período; "hoje" e vencidas pelo dia de São Paulo
 * e pelo calendário bancário, como a lista de títulos).
 */
export type DashboardFinanceSnapshot = {
  /** F7-LOTE-IA: lados que o perfil não vê. As somas deles ficam em 0 aqui e saem `null` na resposta. Ausente = vê os dois. */
  hidden?: readonly FinanceDirection[];
  /** Parcelas visíveis (todas as situações), para o estado do dataset. */
  titleCount: number;
  /** Σ das linhas de CAIXA dos títulos a receber no período (baixas − estornos, com multa e juros). */
  receivedCents: number;
  /** O mesmo no período anterior (mesma duração). */
  previousReceivedCents: number;
  /** Baixas de títulos a receber no período que não foram estornadas. */
  receiptsCount: number;
  /** Σ das linhas de caixa dos títulos a pagar no período (positivo = saiu dinheiro). */
  paidCents: number;
  /** Série mensal (AAAA-MM) do período: entradas e saídas de caixa dos títulos. */
  monthly: Array<{ period: string; inCents: number; outCents: number }>;
  /** Aberto (valor − pago) de todas as parcelas a receber abertas ou parciais (vencidas inclusive). */
  receivablesOpenCents: number;
  /** Aberto das parcelas a receber vencidas (depois do próximo dia útil do vencimento). */
  receivableOverdueCents: number;
  /** Aberto das parcelas a receber que vencem de hoje (ou do início do período) até o fim do período. */
  receivableForecastCents: number;
  /** Aberto de todas as parcelas a pagar abertas ou parciais. */
  payablesOpenCents: number;
  /** Aberto das parcelas a pagar que vencem de hoje (ou do início do período) até o fim do período. */
  payableForecastCents: number;
  /** Parcelas a receber vencidas (até 200, pelo vencimento) e quantas são no total. */
  overdueReceivables: Array<{ installmentId: string; title: string; dueDate: string; openCents: number; ownerId: string }>;
  overdueReceivablesTotal: number;
};

export type DashboardFinanceLoadInput = {
  tenantId: string;
  companyId: string;
  from: Date;
  to: Date;
  previousFrom: Date;
  previousTo: Date;
  timezone: string;
};

/** Quem lê o razão para o painel (a rota liga a visibilidade do perfil). */
export type DashboardFinanceLoader = { load(input: DashboardFinanceLoadInput): Promise<DashboardFinanceSnapshot> };
export type DashboardAvailability = 'available' | 'partial' | 'unavailable';

export type DashboardQuery = {
  tenantId: string;
  companyId: string;
  from: Date;
  to: Date;
  timezone: string;
  page: number;
  pageSize: number;
  requestId?: string;
};

export type DashboardDatasetState = {
  resource: DashboardResource;
  status: 'available' | 'unavailable';
  recordCount: number;
  reasonCode?: 'DASHBOARD_DATASET_UNAVAILABLE' | 'PERMISSION_DENIED';
};

export type DashboardAccess = ReadonlySet<DashboardResource>;

export type DashboardMetricKey =
  | 'contacts_created'
  | 'open_deals'
  | 'revenue_received'
  | 'receivables_open'
  | 'tasks_open'
  | 'automations_configured';

export type DashboardMetric = {
  key: DashboardMetricKey;
  value: number | null;
  previousValue: number | null;
  changePercent: number | null;
  trend: 'up' | 'down' | 'flat';
  unit: 'count' | 'BRL';
  status: 'available' | 'unavailable';
  source: DashboardResource;
  sourceUpdatedAt: string | null;
};

export type DashboardRevenuePoint = {
  period: string;
  /** `null` = o perfil não vê esse lado. */
  revenue: number | null;
  expenses: number | null;
};

export type DashboardActivity = {
  id: string;
  resource: DashboardResource;
  title: string;
  status?: string;
  occurredAt: string;
};

export type DashboardAttentionItem = {
  id: string;
  kind: 'overdue_task' | 'overdue_receivable' | 'failed_automation';
  severity: 'critical' | 'high' | 'medium';
  title: string;
  description: string;
  dueAt: string | null;
  /** FIX-O17B: prazo de data pura como dia (AAAA-MM-DD), para a tela mostrar sem hora e sem fuso; `null` quando o prazo é um instante. */
  dueDate?: string | null;
  responsible: string | null;
  impact: string;
  impactAmount: number | null;
  actionLabel: string;
  actionHref: string;
  source: 'tasks' | 'finance' | 'automations';
  sourceId: string;
};

export type DashboardJourneyStage = {
  key: 'contacts' | 'conversations' | 'opportunities' | 'proposals' | 'sales' | 'receipts';
  count: number | null;
  value: number | null;
  conversionFromPrevious: number | null;
  status: 'available' | 'unavailable';
  basis: 'period' | 'current';
  source: DashboardResource;
  href: string;
};

export type DashboardFinanceOverview = {
  status: 'available' | 'unavailable';
  /** Por que há valor `null` com o bloco disponível: o lado que o perfil não vê. `null` = nada escondido. */
  notice: string | null;
  received: number | null;
  receivableForecast: number | null;
  receivableOverdue: number | null;
  payablesOpen: number | null;
  expensesPaid: number | null;
  netCashFlow: number | null;
  projectedNetFlow: number | null;
};

export type DashboardServicePriority = {
  id: string;
  customer: string;
  channel: string;
  priority: string;
  assignee: string | null;
  slaDueAt: string | null;
  reason: 'sla_breached' | 'awaiting_team' | 'unassigned';
};

export type DashboardServiceOverview = {
  status: 'available' | 'unavailable';
  awaitingTeamResponse: number | null;
  inProgress: number | null;
  unassigned: number | null;
  aboveSla: number | null;
  firstResponseAverageMinutes: number | null;
  volumeByChannel: Array<{ channel: string; count: number }>;
  priorities: DashboardServicePriority[];
};

export type DashboardOperationOverview = {
  tasks: {
    status: 'available' | 'unavailable';
    dueToday: number | null;
    overdue: number | null;
    open: number | null;
  };
  enabledOptionalModules: string[];
};

export type DashboardSummary = {
  contractVersion: '2026-08-15';
  availability: DashboardAvailability;
  period: { from: string; to: string; timezone: string };
  definitions: {
    contactsCreated: 'customers (parties with the customer role) whose createdAt is inside the requested period';
    openDeals: 'current pipeline opportunities whose status is open (aberta)';
    revenueReceived: 'cash ledger lines of receivable titles (settlements minus reversals, fine and interest included) dated inside the requested period';
    receivablesOpen: 'open amount (value minus paid) of receivable installments that are open or partially paid, overdue included';
    tasksOpen: 'current tasks whose canonical status is not done or closed';
    automationsConfigured: 'current configured automation records';
    attention: 'verified overdue tasks, overdue receivables and failed automation runs; critical task age is 7 days, critical receivable age is 30 days or value is at least BRL 10000';
    commercialJourney: 'period volumes by canonical source; proposals are open opportunities in a Proposta stage (current stock); sales are confirmed sales documents issued in the period (same source as the sales report); cross-stage conversion is null when record linkage cannot prove a cohort conversion';
    financeOverview: 'realized cash movement of titles in the ledger and projected open installments due until the end of the period; it is not bank balance, accounting revenue, profit or margin';
    serviceOverview: 'inbox_thread records only; awaiting team means the latest valid message is from the customer';
    operationOverview: 'current task obligations plus optional modules explicitly enabled for the company';
  };
  datasets: DashboardDatasetState[];
  metrics: DashboardMetric[];
  revenue: DashboardRevenuePoint[];
  attention: { items: DashboardAttentionItem[]; total: number };
  commercialJourney: DashboardJourneyStage[];
  financeOverview: DashboardFinanceOverview;
  serviceOverview: DashboardServiceOverview;
  operationOverview: DashboardOperationOverview;
  recentActivity: {
    items: DashboardActivity[];
    total: number;
    page: number;
    pageSize: number;
    hasNextPage: boolean;
  };
  generatedAt: string;
};
