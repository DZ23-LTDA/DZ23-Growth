import { dashboardResources } from './dashboard.types.js';

import type { WorkspaceRecordData } from '../workspace-records/index.js';
import type {
  DashboardActivity,
  DashboardAttentionItem,
  DashboardAccess,
  DashboardDatasetState,
  DashboardMetric,
  DashboardFinanceOverview,
  DashboardJourneyStage,
  DashboardOperationOverview,
  DashboardQuery,
  DashboardResource,
  DashboardRevenuePoint,
  DashboardServiceOverview,
  DashboardSummary,
} from './dashboard.types.js';

type DashboardRecord = WorkspaceRecordData & { id: string };

/**
 * F2-I2: de onde o painel lê cada dataset. Os comerciais (`customers`, `opportunities`, `sales`) vêm do
 * domínio novo (ver `dashboard-commercial.source.ts`); o período vai junto porque as vendas são lidas
 * só no período (data de emissão no fuso do painel).
 */
export type DashboardDataSource = {
  listAll(input: { tenantId: string; companyId: string; resource: DashboardResource; from: Date; to: Date; timezone: string }): Promise<WorkspaceRecordData[]>;
};
type ResourceResult = { resource: DashboardResource; records: DashboardRecord[]; available: boolean; reasonCode?: DashboardDatasetState['reasonCode'] };

const closedTaskStatuses = new Set(['done', 'closed', 'completed', 'concluida', 'concluída', 'concluido', 'concluído']);
const receivedFinanceStatuses = new Set(['paid', 'received', 'paga', 'pago', 'recebida', 'recebido']);
const openFinanceStatuses = new Set(['open', 'pending', 'overdue', 'aberta', 'aberto', 'pendente', 'vencida', 'vencido', 'atrasada', 'atrasado']);
const expenseStatuses = new Set(['expense', 'despesa', 'paga_despesa', 'paid_expense']);

export class DashboardService {
  constructor(
    private readonly records: DashboardDataSource,
    private readonly now: () => Date = () => new Date(),
    private readonly onDatasetError?: (event: { resource: DashboardResource; tenantId: string; companyId: string; requestId?: string; errorName: string }) => void,
  ) {}

  async summary(query: DashboardQuery, access: DashboardAccess = new Set(dashboardResources)): Promise<DashboardSummary> {
    const resources = await Promise.all(dashboardResources.map((resource) => this.load(query, resource, access)));
    const byResource = new Map(resources.map((result) => [result.resource, result]));
    const customers = this.inPeriod(byResource.get('customers')?.records ?? [], query, 'created');
    const opportunities = byResource.get('opportunities')?.records ?? [];
    const finance = this.inPeriod(byResource.get('finance')?.records ?? [], query, 'payment');
    const tasks = byResource.get('tasks')?.records ?? [];
    const automations = byResource.get('automations')?.records ?? [];
    const previousQuery = previousPeriod(query);
    const previousCustomers = this.inPeriod(byResource.get('customers')?.records ?? [], previousQuery, 'created');
    const previousFinance = this.inPeriod(byResource.get('finance')?.records ?? [], previousQuery, 'payment');

    const metric = (key: DashboardMetric['key'], source: DashboardResource, value: number, previousValue: number | null, sourceRows: DashboardRecord[]): DashboardMetric => {
      const available = byResource.get(source)?.available === true;
      const comparison = compare(value, previousValue);
      return {
        key, value: available ? value : null, previousValue: available ? previousValue : null,
        changePercent: available ? comparison.changePercent : null,
        trend: available ? comparison.trend : 'flat',
        unit: key.includes('revenue') || key.includes('receivables') ? 'BRL' : 'count',
        status: available ? 'available' : 'unavailable', source,
        sourceUpdatedAt: available ? latestSourceUpdate(sourceRows) : null,
      };
    };
    const openOpportunities = opportunities.filter(isOpenOpportunity).length;
    const openTasks = tasks.filter((record) => !closedTaskStatuses.has(status(record))).length;
    const received = finance.filter((record) => receivedFinanceStatuses.has(status(record)) && isIncoming(record)).reduce((sum, record) => sum + amount(record), 0);
    const previousReceived = previousFinance.filter((record) => receivedFinanceStatuses.has(status(record)) && isIncoming(record)).reduce((sum, record) => sum + amount(record), 0);
    const currentFinance = byResource.get('finance')?.records ?? [];
    const receivables = currentFinance.filter((record) => openFinanceStatuses.has(status(record)) && isIncoming(record)).reduce((sum, record) => sum + amount(record), 0);
    const metrics: DashboardMetric[] = [
      metric('contacts_created', 'customers', customers.length, previousCustomers.length, byResource.get('customers')?.records ?? []),
      metric('open_deals', 'opportunities', openOpportunities, null, opportunities),
      metric('revenue_received', 'finance', received, previousReceived, finance),
      metric('receivables_open', 'finance', receivables, null, currentFinance),
      metric('tasks_open', 'tasks', openTasks, null, tasks),
      metric('automations_configured', 'automations', automations.length, null, automations),
    ];
    const activities = resources
      .filter((result) => result.available)
      .flatMap((result) => this.inPeriod(result.records, query, 'updated').map((record) => activity(result.resource, record)))
      .filter((item): item is DashboardActivity => item !== undefined)
      .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt) || left.id.localeCompare(right.id));
    const offset = (query.page - 1) * query.pageSize;
    const attention = attentionItems(tasks, currentFinance, automations, this.now());
    const availableCount = resources.filter((result) => result.available).length;

    return {
      contractVersion: '2026-08-15',
      availability: availableCount === resources.length ? 'available' : availableCount === 0 ? 'unavailable' : 'partial',
      period: { from: query.from.toISOString(), to: query.to.toISOString(), timezone: query.timezone },
      definitions: {
        contactsCreated: 'customers (parties with the customer role) whose createdAt is inside the requested period',
        openDeals: 'current pipeline opportunities whose status is open (aberta)',
        revenueReceived: 'incoming finance records with canonical received status and a valid payment timestamp inside the requested period',
        receivablesOpen: 'current finance records with canonical open or overdue status',
        tasksOpen: 'current tasks whose canonical status is not done or closed',
        automationsConfigured: 'current configured automation records',
        attention: 'verified overdue tasks, overdue receivables and failed automation runs; critical task age is 7 days, critical receivable age is 30 days or value is at least BRL 10000',
        commercialJourney: 'period volumes by canonical source; proposals are open opportunities in a Proposta stage (current stock); sales are confirmed sales documents issued in the period (same source as the sales report); cross-stage conversion is null when record linkage cannot prove a cohort conversion',
        financeOverview: 'realized and projected net movement derived from explicit direction, canonical status and valid due or payment timestamps; it is not bank balance, accounting revenue, profit or margin',
        serviceOverview: 'inbox_thread records only; awaiting team means the latest valid message is from the customer',
        operationOverview: 'current task obligations plus optional modules explicitly enabled for the company',
      },
      datasets: resources.map(datasetState),
      metrics,
      revenue: byResource.get('finance')?.available ? revenueSeries(finance, query.timezone) : [],
      attention: { items: attention.slice(0, 20), total: attention.length },
      commercialJourney: commercialJourney(byResource, query),
      financeOverview: financeOverview(byResource.get('finance'), query, this.now()),
      serviceOverview: serviceOverview(byResource.get('whatsapp'), query, this.now()),
      operationOverview: operationOverview(byResource.get('tasks'), byResource.get('modules'), this.now()),
      recentActivity: {
        items: activities.slice(offset, offset + query.pageSize), total: activities.length,
        page: query.page, pageSize: query.pageSize, hasNextPage: offset + query.pageSize < activities.length,
      },
      generatedAt: this.now().toISOString(),
    };
  }

  private async load(query: DashboardQuery, resource: DashboardResource, access: DashboardAccess): Promise<ResourceResult> {
    if (!access.has(resource)) return { resource, records: [], available: false, reasonCode: 'PERMISSION_DENIED' };
    try {
      const rows = await this.records.listAll({ tenantId: query.tenantId, companyId: query.companyId, resource, from: query.from, to: query.to, timezone: query.timezone });
      return { resource, records: rows.filter(isDashboardRecord), available: true };
    } catch (error) {
      this.onDatasetError?.({
        resource, tenantId: query.tenantId, companyId: query.companyId,
        ...(query.requestId ? { requestId: query.requestId } : {}),
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return { resource, records: [], available: false };
    }
  }

  private inPeriod(records: DashboardRecord[], query: DashboardQuery, kind: 'created' | 'updated' | 'payment'): DashboardRecord[] {
    return records.filter((record) => {
      const date = recordDate(record, kind);
      return date !== undefined && date >= query.from.getTime() && date <= query.to.getTime();
    });
  }
}

function previousPeriod(query: DashboardQuery): DashboardQuery {
  const duration = query.to.getTime() - query.from.getTime();
  const previousTo = new Date(query.from.getTime() - 1);
  return { ...query, from: new Date(previousTo.getTime() - duration), to: previousTo };
}

function compare(value: number, previousValue: number | null): Pick<DashboardMetric, 'changePercent' | 'trend'> {
  if (previousValue === null) return { changePercent: null, trend: 'flat' };
  const trend = value > previousValue ? 'up' : value < previousValue ? 'down' : 'flat';
  if (previousValue === 0) return { changePercent: value === 0 ? 0 : null, trend };
  return { changePercent: Math.round(((value - previousValue) / Math.abs(previousValue)) * 10_000) / 100, trend };
}

function latestSourceUpdate(records: DashboardRecord[]): string | null {
  const timestamps = records.map((record) => recordDate(record, 'updated')).filter((value): value is number => value !== undefined);
  return timestamps.length > 0 ? new Date(Math.max(...timestamps)).toISOString() : null;
}

function datasetState(result: ResourceResult): DashboardDatasetState {
  return result.available
    ? { resource: result.resource, status: 'available', recordCount: result.records.length }
    : { resource: result.resource, status: 'unavailable', recordCount: 0, reasonCode: result.reasonCode ?? 'DASHBOARD_DATASET_UNAVAILABLE' };
}

/** Registro de demonstração (F1-F3, `__demo: true`) nunca entra em métrica, total ou atividade do Início. */
function isDashboardRecord(value: WorkspaceRecordData): value is DashboardRecord {
  return typeof value.id === 'string' && value.id.length > 0 && value.__demo !== true;
}

function string(record: DashboardRecord, ...keys: string[]): string {
  for (const key of keys) if (typeof record[key] === 'string' && record[key].trim()) return record[key].trim();
  return '';
}

function status(record: DashboardRecord): string {
  return string(record, 'status').toLocaleLowerCase('pt-BR');
}

function amount(record: DashboardRecord): number {
  for (const key of ['amount', 'value', 'total']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return 0;
}

function isIncoming(record: DashboardRecord): boolean {
  const direction = string(record, 'direction').toLocaleLowerCase('pt-BR');
  return direction === 'in' || direction === 'receber';
}

function isOutgoing(record: DashboardRecord): boolean {
  const direction = string(record, 'direction').toLocaleLowerCase('pt-BR');
  return direction === 'out' || direction === 'pagar';
}

/** F2-I2: oportunidade do funil (C7) aberta: estado explícito, nunca adivinhado pelo nome da coluna. */
function isOpenOpportunity(record: DashboardRecord): boolean {
  return status(record) === 'aberta';
}

/** Proposta = oportunidade ABERTA numa etapa de proposta (no funil padrão, "Proposta"). */
function isProposal(record: DashboardRecord): boolean {
  return isOpenOpportunity(record) && /proposta|proposal/iu.test(string(record, 'stageName'));
}

/** Centavos inteiros do registro comercial (`valueCents` da oportunidade, `totalCents` da venda). */
function cents(record: DashboardRecord, key: 'valueCents' | 'totalCents'): number {
  const value = record[key];
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
}

/** Soma em centavos e só então converte para reais (o contrato do painel é em BRL). */
function sumCents(records: DashboardRecord[], key: 'valueCents' | 'totalCents'): number {
  return records.reduce((total, record) => total + cents(record, key), 0) / 100;
}

function recordDate(record: DashboardRecord, kind: 'created' | 'updated' | 'payment'): number | undefined {
  const value = kind === 'payment'
    ? string(record, 'paidAt', 'receivedAt')
    : kind === 'created' ? string(record, 'createdAt') : string(record, 'updatedAt', 'createdAt');
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * What to call a change when the record carries no name of its own. This used
 * to print the resource key — the feed showed rows reading "modules", "deals",
 * "whatsapp" as if those were the names of things that had happened.
 */
const UNNAMED_ACTIVITY: Record<DashboardResource, string> = {
  customers: 'Cliente atualizado',
  opportunities: 'Oportunidade atualizada',
  sales: 'Venda confirmada',
  finance: 'Lançamento financeiro atualizado',
  tasks: 'Tarefa atualizada',
  automations: 'Automação atualizada',
  whatsapp: 'Conversa atualizada',
  modules: 'Módulos atualizados',
};

function activity(resource: DashboardResource, record: DashboardRecord): DashboardActivity | undefined {
  const timestamp = recordDate(record, 'updated');
  if (timestamp === undefined) return undefined;
  const recordStatus = status(record);
  return {
    id: `${resource}:${record.id}`, resource,
    title: string(record, 'title', 'name', 'contactName', 'customerName', 'description')
      || UNNAMED_ACTIVITY[resource],
    ...(recordStatus ? { status: recordStatus } : {}), occurredAt: new Date(timestamp).toISOString(),
  };
}

function revenueSeries(records: DashboardRecord[], timezone: string): DashboardRevenuePoint[] {
  const buckets = new Map<string, DashboardRevenuePoint>();
  for (const record of records) {
    const timestamp = recordDate(record, 'payment');
    if (timestamp === undefined) continue;
    const period = zonedMonth(new Date(timestamp), timezone);
    const bucket = buckets.get(period) ?? { period, revenue: 0, expenses: 0 };
    const value = amount(record);
    if (receivedFinanceStatuses.has(status(record)) && isIncoming(record)) bucket.revenue += value;
    if ((receivedFinanceStatuses.has(status(record)) || expenseStatuses.has(status(record))) && isOutgoing(record)) bucket.expenses += value;
    buckets.set(period, bucket);
  }
  return [...buckets.values()].sort((left, right) => left.period.localeCompare(right.period));
}

function zonedMonth(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit' }).formatToParts(date);
  const year = parts.find((part) => part.type === 'year')?.value ?? '0000';
  const month = parts.find((part) => part.type === 'month')?.value ?? '00';
  return `${year}-${month}`;
}

function commercialJourney(resources: Map<DashboardResource, ResourceResult>, query: DashboardQuery): DashboardJourneyStage[] {
  const customers = resources.get('customers');
  const whatsapp = resources.get('whatsapp');
  const opportunities = resources.get('opportunities');
  const sales = resources.get('sales');
  const finance = resources.get('finance');
  const periodCustomers = inRange(customers?.records ?? [], query, 'created');
  const threads = inRange((whatsapp?.records ?? []).filter(isInboxThread), query, 'created');
  const periodOpportunities = inRange(opportunities?.records ?? [], query, 'created');
  const proposals = (opportunities?.records ?? []).filter(isProposal);
  // C8: vendas confirmadas emitidas no período (a fonte já lê só o período; confere de novo pela data).
  const from = zonedDay(query.from, query.timezone);
  const to = zonedDay(query.to, query.timezone);
  const periodSales = (sales?.records ?? []).filter((record) => status(record) === 'confirmada' && string(record, 'issueDate') >= from && string(record, 'issueDate') <= to);
  const receipts = inRange((finance?.records ?? []).filter((record) => receivedFinanceStatuses.has(status(record)) && isIncoming(record)), query, 'payment');
  const stage = (key: DashboardJourneyStage['key'], result: ResourceResult | undefined, count: number, value: number | null, basis: DashboardJourneyStage['basis'], href: string): DashboardJourneyStage => ({
    key, count: result?.available ? count : null, value: result?.available ? value : null,
    conversionFromPrevious: null, status: result?.available ? 'available' : 'unavailable', source: result?.resource ?? sourceForStage(key), basis, href,
  });
  return [
    stage('contacts', customers, periodCustomers.length, null, 'period', '/dashboard/contatos'),
    stage('conversations', whatsapp, threads.length, null, 'period', '/dashboard/mensagens'),
    stage('opportunities', opportunities, periodOpportunities.length, sumCents(periodOpportunities, 'valueCents'), 'period', '/dashboard/funil'),
    stage('proposals', opportunities, proposals.length, sumCents(proposals, 'valueCents'), 'current', '/dashboard/funil'),
    stage('sales', sales, periodSales.length, sumCents(periodSales, 'totalCents'), 'period', '/dashboard/vendas'),
    stage('receipts', finance, receipts.length, sum(receipts), 'period', '/dashboard/financeiro'),
  ];
}

function financeOverview(result: ResourceResult | undefined, query: DashboardQuery, now: Date): DashboardFinanceOverview {
  if (!result?.available) return { status: 'unavailable', received: null, receivableForecast: null, receivableOverdue: null, payablesOpen: null, expensesPaid: null, netCashFlow: null, projectedNetFlow: null };
  const paid = inRange(result.records.filter((record) => receivedFinanceStatuses.has(status(record)) || expenseStatuses.has(status(record))), query, 'payment');
  const received = sum(paid.filter(isIncoming));
  const expensesPaid = sum(paid.filter(isOutgoing));
  const open = result.records.filter((record) => openFinanceStatuses.has(status(record)));
  const overdueIncoming = open.filter((record) => isIncoming(record) && isBeforeNow(record, now));
  const forecastIncoming = open.filter((record) => isIncoming(record) && dueInRange(record, query, now));
  const openOutgoing = open.filter(isOutgoing);
  const projectedOutgoing = openOutgoing.filter((record) => dueInRange(record, query, now));
  return {
    status: 'available', received, receivableForecast: sum(forecastIncoming), receivableOverdue: sum(overdueIncoming),
    payablesOpen: sum(openOutgoing), expensesPaid, netCashFlow: received - expensesPaid,
    projectedNetFlow: sum(forecastIncoming) - sum(projectedOutgoing),
  };
}

function serviceOverview(result: ResourceResult | undefined, query: DashboardQuery, now: Date): DashboardServiceOverview {
  if (!result?.available) return { status: 'unavailable', awaitingTeamResponse: null, inProgress: null, unassigned: null, aboveSla: null, firstResponseAverageMinutes: null, volumeByChannel: [], priorities: [] };
  const threads = result.records.filter(isInboxThread);
  const unresolved = threads.filter((record) => !/resolvid|resolved|closed|fechad/.test(status(record)));
  const awaiting = unresolved.filter((record) => latestMessageAuthor(record) === 'customer');
  const unassigned = unresolved.filter((record) => !string(record, 'assignedTo', 'assignee', 'responsibleId'));
  const aboveSla = unresolved.filter((record) => (dateFrom(record, 'slaDueAt') ?? Number.MAX_SAFE_INTEGER) < now.getTime());
  const channels = new Map<string, number>();
  for (const record of inRange(threads, query, 'created')) {
    const channel = string(record, 'channel', 'channelType', 'provider') || 'Não informado';
    channels.set(channel, (channels.get(channel) ?? 0) + 1);
  }
  const responseTimes = threads.map(firstResponseMinutes).filter((value): value is number => value !== null);
  const priorityMap = new Map<string, DashboardServiceOverview['priorities'][number]>();
  for (const [reason, records] of [['unassigned', unassigned], ['awaiting_team', awaiting], ['sla_breached', aboveSla]] as const) {
    for (const record of records) priorityMap.set(record.id, {
      id: record.id, customer: string(record, 'customerName', 'contactName', 'name') || 'Cliente não identificado',
      channel: string(record, 'channel', 'channelType', 'provider') || 'Não informado', priority: reason === 'sla_breached' ? 'Crítica' : reason === 'awaiting_team' ? 'Alta' : 'Média',
      assignee: nullableString(record, 'assignedToName', 'assignee', 'responsibleName'), slaDueAt: nullableDate(record, 'slaDueAt'), reason,
    });
  }
  return {
    status: 'available', awaitingTeamResponse: awaiting.length,
    inProgress: threads.filter((record) => /andamento|in_progress|atendimento/.test(status(record))).length,
    unassigned: unassigned.length, aboveSla: aboveSla.length,
    firstResponseAverageMinutes: responseTimes.length ? Math.round(responseTimes.reduce((total, value) => total + value, 0) / responseTimes.length) : null,
    volumeByChannel: [...channels.entries()].map(([channel, count]) => ({ channel, count })).sort((left, right) => right.count - left.count || left.channel.localeCompare(right.channel)),
    priorities: [...priorityMap.values()].sort((left, right) => priorityRank(left.reason) - priorityRank(right.reason) || left.id.localeCompare(right.id)).slice(0, 10),
  };
}

function operationOverview(tasks: ResourceResult | undefined, modules: ResourceResult | undefined, now: Date): DashboardOperationOverview {
  const open = tasks?.available ? tasks.records.filter((record) => !closedTaskStatuses.has(status(record))) : [];
  const today = localDateKey(now);
  return {
    tasks: tasks?.available ? {
      status: 'available', open: open.length,
      dueToday: open.filter((record) => dateKey(record, 'dueAt', 'dueDate', 'deadline') === today).length,
      overdue: open.filter((record) => (dateFrom(record, 'dueAt', 'dueDate', 'deadline') ?? Number.MAX_SAFE_INTEGER) < now.getTime()).length,
    } : { status: 'unavailable', open: null, dueToday: null, overdue: null },
    enabledOptionalModules: modules?.available ? modules.records.filter((record) => string(record, 'recordType') === 'module_state' && record.enabled === true).map((record) => string(record, 'moduleId')).filter(Boolean).sort() : [],
  };
}

function inRange(records: DashboardRecord[], query: DashboardQuery, kind: 'created' | 'updated' | 'payment'): DashboardRecord[] {
  return records.filter((record) => { const timestamp = recordDate(record, kind); return timestamp !== undefined && timestamp >= query.from.getTime() && timestamp <= query.to.getTime(); });
}

function isInboxThread(record: DashboardRecord): boolean { return string(record, 'recordType') === 'inbox_thread'; }
function sum(records: DashboardRecord[]): number { return records.reduce((total, record) => total + amount(record), 0); }
function sourceForStage(key: DashboardJourneyStage['key']): DashboardResource { return key === 'contacts' ? 'customers' : key === 'conversations' ? 'whatsapp' : key === 'receipts' ? 'finance' : key === 'sales' ? 'sales' : 'opportunities'; }
function dueInRange(record: DashboardRecord, query: DashboardQuery, now: Date): boolean { const due = dateFrom(record, 'dueAt', 'dueDate'); return due !== undefined && due >= Math.max(query.from.getTime(), now.getTime()) && due <= query.to.getTime(); }
function isBeforeNow(record: DashboardRecord, now: Date): boolean { const due = dateFrom(record, 'dueAt', 'dueDate'); return due !== undefined && due < now.getTime(); }
function array(value: unknown): Array<Record<string, unknown>> { return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null) : []; }
function stringValue(value: Record<string, unknown>, ...keys: string[]): string { for (const key of keys) if (typeof value[key] === 'string') return value[key].trim().toLowerCase(); return ''; }
function dateValue(value: Record<string, unknown>, ...keys: string[]): number { const parsed = Date.parse(stringValue(value, ...keys)); return Number.isFinite(parsed) ? parsed : Number.NaN; }
function messages(record: DashboardRecord): Array<Record<string, unknown>> { return array(record.messages).filter((message) => Number.isFinite(dateValue(message, 'at', 'createdAt'))).sort((left, right) => dateValue(left, 'at', 'createdAt') - dateValue(right, 'at', 'createdAt')); }
function latestMessageAuthor(record: DashboardRecord): string { const latest = messages(record).at(-1); return latest ? stringValue(latest, 'author') : ''; }
function firstResponseMinutes(record: DashboardRecord): number | null { const valid = messages(record); const customerIndex = valid.findIndex((message) => stringValue(message, 'author') === 'customer'); const customerMessage = valid[customerIndex]; if (!customerMessage) return null; const start = dateValue(customerMessage, 'at', 'createdAt'); const response = valid.slice(customerIndex + 1).find((message) => stringValue(message, 'author') === 'agent'); return response ? Math.max(0, Math.round((dateValue(response, 'at', 'createdAt') - start) / 60_000)) : null; }
function priorityRank(reason: DashboardServiceOverview['priorities'][number]['reason']): number { return reason === 'sla_breached' ? 0 : reason === 'awaiting_team' ? 1 : 2; }
function zonedDay(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '00';
  return `${part('year')}-${part('month')}-${part('day')}`;
}
function localDateKey(date: Date): string { return date.toISOString().slice(0, 10); }
function dateKey(record: DashboardRecord, ...keys: string[]): string { const value = dateFrom(record, ...keys); return value === undefined ? '' : new Date(value).toISOString().slice(0, 10); }

function attentionItems(tasks: DashboardRecord[], finance: DashboardRecord[], automations: DashboardRecord[], now: Date): DashboardAttentionItem[] {
  const nowMs = now.getTime();
  const taskItems = tasks.flatMap((record): DashboardAttentionItem[] => {
    const dueAt = dateFrom(record, 'dueAt', 'dueDate', 'deadline');
    if (closedTaskStatuses.has(status(record)) || dueAt === undefined || dueAt >= nowMs) return [];
    const days = overdueDays(dueAt, nowMs);
    return [{
      id: `overdue_task:${record.id}`, kind: 'overdue_task', severity: days >= 7 ? 'critical' : days >= 2 ? 'high' : 'medium',
      title: string(record, 'title', 'name') || 'Tarefa sem título', description: `Tarefa atrasada há ${days} ${days === 1 ? 'dia' : 'dias'}.`,
      dueAt: new Date(dueAt).toISOString(), responsible: nullableString(record, 'owner', 'responsibleName', 'assignee'),
      impact: 'Prazo operacional vencido', impactAmount: null, actionLabel: 'Abrir tarefa', actionHref: '/dashboard/tarefas', source: 'tasks', sourceId: record.id,
    }];
  });
  const financeItems = finance.flatMap((record): DashboardAttentionItem[] => {
    const dueAt = dateFrom(record, 'dueAt', 'dueDate');
    if (!isIncoming(record) || !openFinanceStatuses.has(status(record)) || dueAt === undefined || dueAt >= nowMs) return [];
    const value = amount(record);
    const days = overdueDays(dueAt, nowMs);
    return [{
      id: `overdue_receivable:${record.id}`, kind: 'overdue_receivable', severity: days >= 30 || value >= 10_000 ? 'critical' : days >= 7 || value >= 2_000 ? 'high' : 'medium',
      title: string(record, 'customer', 'customerName', 'description', 'title') || 'Recebível sem identificação',
      description: `Cobrança vencida há ${days} ${days === 1 ? 'dia' : 'dias'}.`, dueAt: new Date(dueAt).toISOString(),
      responsible: nullableString(record, 'responsibleName', 'owner', 'assignee'), impact: `Valor em atraso: ${formatBrl(value)}`, impactAmount: value,
      actionLabel: 'Revisar cobrança', actionHref: '/dashboard/financeiro', source: 'finance', sourceId: record.id,
    }];
  });
  const automationItems = automations.flatMap((record): DashboardAttentionItem[] => {
    if (string(record, 'recordType') !== 'automation_run' || !new Set(['failed', 'dead_letter']).has(status(record))) return [];
    const failedAt = nullableDate(record, 'finishedAt', 'updatedAt');
    return [{
      id: `failed_automation:${record.id}`, kind: 'failed_automation', severity: 'high',
      title: string(record, 'ruleName', 'name', 'title', 'templateKey') || 'Execução de automação sem identificação',
      description: failedAt ? `Falha registrada em ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(failedAt))}.` : 'A execução registrada terminou com falha.',
      dueAt: null, responsible: nullableString(record, 'responsibleName', 'owner'),
      impact: 'Fluxo automático interrompido', impactAmount: null, actionLabel: 'Ver status e logs', actionHref: '/dashboard/monitoramento', source: 'automations', sourceId: record.id,
    }];
  });
  const severity = { critical: 0, high: 1, medium: 2 } as const;
  return [...taskItems, ...financeItems, ...automationItems].sort((left, right) =>
    severity[left.severity] - severity[right.severity]
      || nullableTime(left.dueAt) - nullableTime(right.dueAt)
      || (right.impactAmount ?? -1) - (left.impactAmount ?? -1)
      || left.id.localeCompare(right.id));
}

function dateFrom(record: DashboardRecord, ...keys: string[]): number | undefined {
  const parsed = Date.parse(string(record, ...keys));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function nullableDate(record: DashboardRecord, ...keys: string[]): string | null {
  const value = dateFrom(record, ...keys);
  return value === undefined ? null : new Date(value).toISOString();
}

function nullableString(record: DashboardRecord, ...keys: string[]): string | null {
  return string(record, ...keys) || null;
}

function overdueDays(dueAt: number, now: number): number {
  return Math.max(1, Math.ceil((now - dueAt) / 86_400_000));
}

function nullableTime(value: string | null): number {
  return value ? Date.parse(value) : Number.MAX_SAFE_INTEGER;
}

function formatBrl(value: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value);
}
