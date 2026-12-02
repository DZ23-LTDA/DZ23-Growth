import type { WorkspaceRecordResource } from '../workspace-records/index.js';

/**
 * F2-I2: os datasets comerciais do Início vêm do domínio novo, não de `workspace_records`:
 * `customers` (pessoas com papel cliente), `opportunities` (funil) e `sales` (vendas confirmadas, C8).
 * Os demais continuam sendo recursos de registro.
 */
export const dashboardCommercialResources = ['customers', 'opportunities', 'sales'] as const;
export const dashboardWorkspaceResources = ['finance', 'tasks', 'automations', 'whatsapp', 'modules'] as const satisfies readonly WorkspaceRecordResource[];
export const dashboardResources = [...dashboardCommercialResources, ...dashboardWorkspaceResources] as const;

export type DashboardCommercialResource = typeof dashboardCommercialResources[number];
export type DashboardWorkspaceResource = typeof dashboardWorkspaceResources[number];
export type DashboardResource = typeof dashboardResources[number];

export function isDashboardCommercialResource(resource: DashboardResource): resource is DashboardCommercialResource {
  return (dashboardCommercialResources as readonly string[]).includes(resource);
}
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
  revenue: number;
  expenses: number;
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
    revenueReceived: 'incoming finance records with canonical received status and a valid payment timestamp inside the requested period';
    receivablesOpen: 'current finance records with canonical open or overdue status';
    tasksOpen: 'current tasks whose canonical status is not done or closed';
    automationsConfigured: 'current configured automation records';
    attention: 'verified overdue tasks, overdue receivables and failed automation runs; critical task age is 7 days, critical receivable age is 30 days or value is at least BRL 10000';
    commercialJourney: 'period volumes by canonical source; proposals are open opportunities in a Proposta stage (current stock); sales are confirmed sales documents issued in the period (same source as the sales report); cross-stage conversion is null when record linkage cannot prove a cohort conversion';
    financeOverview: 'realized and projected net movement derived from explicit direction, canonical status and valid due or payment timestamps; it is not bank balance, accounting revenue, profit or margin';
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
