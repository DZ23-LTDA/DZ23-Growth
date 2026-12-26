import { api } from "@/lib/api";
import { queryKeys } from "@/services/queryKeys";

export type DashboardPeriodKey = "30d" | "90d" | "180d";
export type DashboardAvailability = "available" | "partial" | "unavailable";
export type DashboardResource =
  | "customers"
  | "opportunities"
  | "sales"
  | "finance"
  | "tasks"
  | "automations"
  | "whatsapp"
  | "modules";
export type DashboardMetricKey =
  | "contacts_created"
  | "open_deals"
  | "revenue_received"
  | "receivables_open"
  | "tasks_open"
  | "automations_configured";

export interface DashboardMetricDto {
  key: DashboardMetricKey;
  value: number | null;
  previousValue?: number | null;
  changePercent?: number | null;
  trend?: "up" | "down" | "flat";
  unit: "count" | "BRL";
  status: "available" | "unavailable";
  source: DashboardResource;
  sourceUpdatedAt?: string | null;
}

export interface DashboardSummaryDto {
  contractVersion: "2026-08-15";
  availability: DashboardAvailability;
  period: { from: string; to: string; timezone: string };
  definitions: Record<string, string>;
  datasets: Array<{
    resource: DashboardResource;
    status: "available" | "unavailable";
    recordCount: number;
    reasonCode?: "DASHBOARD_DATASET_UNAVAILABLE" | "PERMISSION_DENIED";
  }>;
  metrics: DashboardMetricDto[];
  /** `null` = o perfil não vê esse lado. */
  revenue: Array<{ period: string; revenue: number | null; expenses: number | null }>;
  attention: {
    items: DashboardAttentionItemDto[];
    total: number;
  };
  commercialJourney: DashboardJourneyStageDto[];
  financeOverview: DashboardFinanceOverviewDto;
  serviceOverview: DashboardServiceOverviewDto;
  operationOverview: DashboardOperationOverviewDto;
  recentActivity: {
    items: Array<{
      id: string;
      resource: DashboardResource;
      title: string;
      status?: string;
      occurredAt: string;
    }>;
    total: number;
    page: number;
    pageSize: number;
    hasNextPage: boolean;
  };
  generatedAt: string;
}

export interface DashboardJourneyStageDto {
  key: "contacts" | "conversations" | "opportunities" | "proposals" | "sales" | "receipts";
  count: number | null;
  value: number | null;
  conversionFromPrevious: number | null;
  /**
   * Which clock the count is on. The API has always sent this; the DTO simply
   * never declared it, so the panel rendered period flow and current stock side
   * by side as if they measured the same thing.
   */
  basis: "period" | "current";
  status: "available" | "unavailable";
  source: DashboardResource;
  href: string;
}

export interface DashboardFinanceOverviewDto {
  status: "available" | "unavailable";
  received: number | null;
  receivableForecast: number | null;
  receivableOverdue: number | null;
  payablesOpen: number | null;
  expensesPaid: number | null;
  netCashFlow: number | null;
  projectedNetFlow: number | null;
}

export interface DashboardServicePriorityDto {
  id: string;
  customer: string;
  channel: string;
  priority: string;
  assignee: string | null;
  slaDueAt: string | null;
  reason: "sla_breached" | "awaiting_team" | "unassigned";
}

export interface DashboardServiceOverviewDto {
  status: "available" | "unavailable";
  awaitingTeamResponse: number | null;
  inProgress: number | null;
  unassigned: number | null;
  aboveSla: number | null;
  firstResponseAverageMinutes: number | null;
  volumeByChannel: Array<{ channel: string; count: number }>;
  priorities: DashboardServicePriorityDto[];
}

export interface DashboardOperationOverviewDto {
  tasks: {
    status: "available" | "unavailable";
    dueToday: number | null;
    overdue: number | null;
    open: number | null;
  };
  enabledOptionalModules: string[];
}

export interface DashboardAttentionItemDto {
  id: string;
  kind: "overdue_task" | "overdue_receivable" | "failed_automation";
  severity: "critical" | "high" | "medium";
  title: string;
  description: string;
  dueAt: string | null;
  /** Prazo de data pura como dia (AAAA-MM-DD): a tela mostra só a data, sem hora e sem fuso. `null`/ausente = prazo com horário. */
  dueDate?: string | null;
  responsible: string | null;
  impact: string;
  impactAmount: number | null;
  actionLabel: string;
  actionHref: string;
  source: "tasks" | "finance" | "automations";
  sourceId: string;
}

interface ApiEnvelope<T> {
  data: T;
}

export interface DashboardFilters {
  companyId: string;
  period: DashboardPeriodKey;
  timezone: string;
}

export function dashboardDateRange(period: DashboardPeriodKey, now = new Date()) {
  const days = Number.parseInt(period, 10);
  const to = new Date(now);
  const from = new Date(to);
  from.setUTCDate(from.getUTCDate() - days);
  return { from: from.toISOString(), to: to.toISOString() };
}

export async function getDashboardSummary(
  filters: DashboardFilters,
): Promise<DashboardSummaryDto> {
  const range = dashboardDateRange(filters.period);
  const response = await api.get<ApiEnvelope<DashboardSummaryDto>>("/api/dashboard/summary", {
    query: {
      companyId: filters.companyId,
      from: range.from,
      to: range.to,
      timezone: filters.timezone,
      page: 1,
      pageSize: 10,
    },
  });
  return response.data;
}

export const dashboardQueryKey = (companyId: string, filters: DashboardFilters) =>
  [...queryKeys.dashboard(companyId), "list", filters.period, filters.timezone] as const;

export type DashboardInsightReasonCode =
  | "SOFIA_LLM_UNAVAILABLE"
  | "SOFIA_OUTPUT_INVALID"
  | "SOFIA_OUTPUT_UNGROUNDED"
  | "DASHBOARD_DATA_UNAVAILABLE";

export interface DashboardInsightDto {
  contractVersion: "2026-08-22";
  status: "available" | "unavailable";
  reasonCode?: DashboardInsightReasonCode;
  headline: string | null;
  highlights: string[];
  risks: string[];
  suggestedActions: Array<{ label: string; href: string }>;
  basedOn: {
    metrics: DashboardMetricKey[];
    unavailableDatasets: DashboardResource[];
    period: { from: string; to: string; timezone: string };
    summaryGeneratedAt: string;
  };
  provider: string | null;
  model: string | null;
  generatedAt: string;
}

export async function getDashboardInsight(
  filters: DashboardFilters,
): Promise<DashboardInsightDto> {
  const range = dashboardDateRange(filters.period);
  // Sofia being unavailable is an expected state the card renders itself; it must
  // never raise the global error toast on top of a working dashboard.
  const response = await api.get<ApiEnvelope<DashboardInsightDto>>("/api/dashboard/insight", {
    query: {
      companyId: filters.companyId,
      from: range.from,
      to: range.to,
      timezone: filters.timezone,
    },
    retry: false,
    skipGlobalErrorHandler: true,
    // The default 20s ceiling was racing this call: a cold summary that needs a
    // retry from the model measured 16-20s in production, so the client was
    // sometimes aborting an answer that was about to arrive.
    timeoutMs: 35_000,
  });
  return response.data;
}

export const dashboardInsightQueryKey = (companyId: string, filters: DashboardFilters) =>
  [...queryKeys.dashboard(companyId), "insight", filters.period, filters.timezone] as const;
