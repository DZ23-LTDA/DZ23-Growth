import { businessToday, instantOfLocalText, zonedInstant } from '../../../shared/src/business-date.js';
import { sumCents as addCents } from '../../../shared/src/money.js';
import { ratioBp } from '../../../shared/src/report-compare.js';
import { DEFAULT_BUSINESS_TIME_ZONE, checkedTimeZone } from '../companies/business-time-zone.js';
import { dashboardResources, isDashboardLedgerResource } from './dashboard.types.js';

import type { FinanceDirection } from '../finance/ledger/ledger.types.js';
import type { WorkspaceRecordData } from '../workspace-records/index.js';
import type {
  DashboardActivity,
  DashboardAttentionItem,
  DashboardAccess,
  DashboardDatasetState,
  DashboardMetric,
  DashboardFinanceLoader,
  DashboardFinanceOverview,
  DashboardFinanceSnapshot,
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
type ResourceResult = {
  resource: DashboardResource;
  records: DashboardRecord[];
  available: boolean;
  reasonCode?: DashboardDatasetState['reasonCode'];
  /** F3-C4: o dataset do razão (financeiro) não tem registros: tem o retrato em centavos. */
  finance?: DashboardFinanceSnapshot;
};

const closedTaskStatuses = new Set(['done', 'closed', 'completed', 'concluida', 'concluída', 'concluido', 'concluído']);

export class DashboardService {
  constructor(
    private readonly records: DashboardDataSource,
    private readonly now: () => Date = () => new Date(),
    private readonly onDatasetError?: (event: { resource: DashboardResource; tenantId: string; companyId: string; requestId?: string; errorName: string }) => void,
    /**
     * F3-C4: o financeiro vem do razão (`DashboardFinanceLoader`, com a visibilidade do perfil já ligada
     * pela rota). Sem ele, o dataset fica indisponível (nunca zero falso).
     */
    private readonly finance?: DashboardFinanceLoader,
    /**
     * JUNÇÃO O15 (O15D): o fuso de negócio da empresa (`companies.timezone`, lido com a RLS da empresa) para o "hoje" das tarefas
     * (prazo hoje e vencidas de data pura). Sem ele, `America/Sao_Paulo` (o padrão da empresa), nunca o dia UTC.
     */
    private readonly businessTimeZone?: (scope: { tenantId: string; companyId: string }) => Promise<string>,
  ) {}

  /**
   * O "hoje" da empresa; `undefined` quando o fuso não pôde ser lido (as contas de prazo ficam indisponíveis, nunca no dia errado).
   * O erro de leitura vai em `failure` (o nome do erro) para quem chama registrar no conjunto que ficou indisponível.
   */
  private async businessDay(query: DashboardQuery): Promise<{ day?: BusinessDay; failure?: string }> {
    try {
      const timeZone = this.businessTimeZone
        ? checkedTimeZone(await this.businessTimeZone({ tenantId: query.tenantId, companyId: query.companyId }))
        : DEFAULT_BUSINESS_TIME_ZONE;
      return { day: { today: businessToday(this.now(), timeZone), timeZone } };
    } catch (error) {
      return { failure: error instanceof Error ? error.name : 'UnknownError' };
    }
  }

  async summary(query: DashboardQuery, access: DashboardAccess = new Set(dashboardResources)): Promise<DashboardSummary> {
    const loaded = await Promise.all(dashboardResources.map((resource) => this.load(query, resource, access)));
    // JUNÇÃO O15 (O15D): o "hoje" das tarefas é o dia da EMPRESA (fuso dela), não o dia UTC (21h-24h de Brasília já era amanhã).
    // FIX-O16B (observação 3 da revisão 5): sem o fuso lido, o conjunto de tarefas também fica indisponível no painel
    // (`availability`, `datasets` e métrica), não só o bloco de tarefas do Início.
    // FIX-O17B (T-O16-02): a cobrança vencida do razão também conta dias no calendário da empresa; por isso o "hoje" é lido quando
    // há tarefas OU razão disponíveis (uma só leitura), e sem o fuso lido os dois conjuntos ficam indisponíveis, pelo mesmo padrão.
    // FIX-F6-W5: o prazo de resposta da conversa também depende do fuso, mas só quando foi gravado sem fuso escrito.
    const dayDependent = (result: ResourceResult): boolean => result.available && (result.resource === 'tasks' || isDashboardLedgerResource(result.resource)
      || (result.resource === 'whatsapp' && result.records.some(hasLocalSlaDue)));
    const { day, failure } = loaded.some(dayDependent) ? await this.businessDay(query) : {};
    const resources = loaded.map((result): ResourceResult => {
      if (day !== undefined || !dayDependent(result)) return result;
      this.onDatasetError?.({ resource: result.resource, tenantId: query.tenantId, companyId: query.companyId, ...(query.requestId !== undefined ? { requestId: query.requestId } : {}), errorName: failure ?? 'UnknownError' });
      return { resource: result.resource, records: [], available: false };
    });
    const byResource = new Map(resources.map((result) => [result.resource, result]));
    const customers = this.inPeriod(byResource.get('customers')?.records ?? [], query, 'created');
    const opportunities = byResource.get('opportunities')?.records ?? [];
    const finance = resources.find((result) => isDashboardLedgerResource(result.resource));
    const ledger = finance?.available ? finance.finance : undefined;
    const tasks = byResource.get('tasks')?.records ?? [];
    const automations = byResource.get('automations')?.records ?? [];
    // R-F6-84 (a): o mesmo recurso guarda execuções, auditoria e recibos; "configuradas" são só as automações cadastradas.
    const automationRules = automations.filter((record) => string(record, 'recordType') === 'automation_rule');
    const previousQuery = previousPeriod(query);
    const previousCustomers = this.inPeriod(byResource.get('customers')?.records ?? [], previousQuery, 'created');

    // `value` é inteiro (centavos do razão ou contagem): a comparação usa o inteiro, e `shown` só converte o que sai na resposta.
    const metric = (key: DashboardMetric['key'], source: DashboardResource, value: number, previousValue: number | null, sourceRows: DashboardRecord[], shown: (value: number) => number = (count) => count, visible = true): DashboardMetric => {
      const available = visible && byResource.get(source)?.available === true;
      const comparison = compare(value, previousValue);
      return {
        key, value: available ? shown(value) : null, previousValue: available && previousValue !== null ? shown(previousValue) : null,
        changePercent: available ? comparison.changePercent : null,
        trend: available ? comparison.trend : 'flat',
        unit: key.includes('revenue') || key.includes('receivables') ? 'BRL' : 'count',
        status: available ? 'available' : 'unavailable', source,
        sourceUpdatedAt: available ? latestSourceUpdate(sourceRows) : null,
      };
    };
    const openOpportunities = opportunities.filter(isOpenOpportunity).length;
    const openTasks = tasks.filter((record) => !closedTaskStatuses.has(status(record))).length;
    const metrics: DashboardMetric[] = [
      metric('contacts_created', 'customers', customers.length, previousCustomers.length, byResource.get('customers')?.records ?? []),
      metric('open_deals', 'opportunities', openOpportunities, null, opportunities),
      // F3-C4: do razão (centavos → reais só aqui); sem data de atualização por registro.
      metric('revenue_received', 'finance', ledger?.receivedCents ?? 0, ledger?.previousReceivedCents ?? 0, [], reais, sees(ledger, 'receber')),
      metric('receivables_open', 'finance', ledger?.receivablesOpenCents ?? 0, null, [], reais, sees(ledger, 'receber')),
      metric('tasks_open', 'tasks', openTasks, null, tasks),
      metric('automations_configured', 'automations', automationRules.length, null, automationRules),
    ];
    const activities = resources
      .filter((result) => result.available)
      .flatMap((result) => this.inPeriod(result.records, query, 'updated').map((record) => activity(result.resource, record)))
      .filter((item): item is DashboardActivity => item !== undefined)
      .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt) || left.id.localeCompare(right.id));
    const offset = (query.page - 1) * query.pageSize;
    const attention = attentionItems(tasks, ledger, automations, this.now(), day);
    // Vencidas além das listadas (até 200) entram no total da atenção, sem item.
    const hiddenOverdue = ledger ? Math.max(0, ledger.overdueReceivablesTotal - ledger.overdueReceivables.length) : 0;
    const availableCount = resources.filter((result) => result.available).length;

    return {
      contractVersion: '2026-08-15',
      availability: availableCount === resources.length ? 'available' : availableCount === 0 ? 'unavailable' : 'partial',
      period: { from: query.from.toISOString(), to: query.to.toISOString(), timezone: query.timezone },
      definitions: {
        contactsCreated: 'customers (parties with the customer role) whose createdAt is inside the requested period',
        openDeals: 'current pipeline opportunities whose status is open (aberta)',
        revenueReceived: 'cash ledger lines of receivable titles (settlements minus reversals, fine and interest included) dated inside the requested period',
        receivablesOpen: 'open amount (value minus paid) of receivable installments that are open or partially paid, overdue included',
        tasksOpen: 'current tasks whose canonical status is not done or closed',
        automationsConfigured: 'current configured automation records',
        attention: 'verified overdue tasks, overdue receivables and failed automation runs; critical task age is 7 days, critical receivable age is 30 days or value is at least BRL 10000',
        commercialJourney: 'period volumes by canonical source; proposals are open opportunities in a Proposta stage (current stock); sales are confirmed sales documents issued in the period (same source as the sales report); cross-stage conversion is null when record linkage cannot prove a cohort conversion',
        financeOverview: 'realized cash movement of titles in the ledger and projected open installments due until the end of the period; it is not bank balance, accounting revenue, profit or margin',
        serviceOverview: 'inbox_thread records only; awaiting team means the latest valid message is from the customer',
        operationOverview: 'current task obligations plus optional modules explicitly enabled for the company',
      },
      datasets: resources.map(datasetState),
      metrics,
      revenue: ledger ? revenueSeries(ledger) : [],
      attention: { items: attention.slice(0, 20), total: attention.length + hiddenOverdue },
      commercialJourney: commercialJourney(byResource, finance, query),
      financeOverview: financeOverview(ledger),
      serviceOverview: serviceOverview(byResource.get('whatsapp'), query, this.now(), day),
      operationOverview: operationOverview(byResource.get('tasks'), byResource.get('modules'), this.now(), day),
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
      if (isDashboardLedgerResource(resource)) {
        if (!this.finance) return { resource, records: [], available: false };
        const previous = previousPeriod(query);
        const snapshot = await this.finance.load({
          tenantId: query.tenantId, companyId: query.companyId, from: query.from, to: query.to,
          previousFrom: previous.from, previousTo: previous.to, timezone: query.timezone,
        });
        return { resource, records: [], available: true, finance: snapshot };
      }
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

  private inPeriod(records: DashboardRecord[], query: DashboardQuery, kind: 'created' | 'updated'): DashboardRecord[] {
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

/** Variação em % (duas casas) pela regra dos relatórios: NBR 5891 sobre |anterior|, com os inteiros da origem — centavos ou contagem, nunca reais (R-F6-86). */
function compare(value: number, previousValue: number | null): Pick<DashboardMetric, 'changePercent' | 'trend'> {
  if (previousValue === null) return { changePercent: null, trend: 'flat' };
  const trend = value > previousValue ? 'up' : value < previousValue ? 'down' : 'flat';
  if (previousValue === 0) return { changePercent: value === 0 ? 0 : null, trend };
  const changeBp = ratioBp(value - previousValue, previousValue);
  return { changePercent: changeBp === null ? null : changeBp / 100, trend };
}

function latestSourceUpdate(records: DashboardRecord[]): string | null {
  const timestamps = records.map((record) => recordDate(record, 'updated')).filter((value): value is number => value !== undefined);
  return timestamps.length > 0 ? new Date(Math.max(...timestamps)).toISOString() : null;
}

function datasetState(result: ResourceResult): DashboardDatasetState {
  return result.available
    ? { resource: result.resource, status: 'available', recordCount: result.finance ? result.finance.titleCount : result.records.length }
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

/** Centavos inteiros → reais (o contrato do painel é em BRL); só no fim, depois de somar em centavos. */
function reais(cents: number): number {
  return cents / 100;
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

function recordDate(record: DashboardRecord, kind: 'created' | 'updated'): number | undefined {
  const value = kind === 'created' ? string(record, 'createdAt') : string(record, 'updatedAt', 'createdAt');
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

/** F7-LOTE-IA: o perfil vê esse lado do financeiro? O que ele não vê sai `null` (não autorizado), nunca 0 (não houve). */
function sees(ledger: DashboardFinanceSnapshot | undefined, direction: FinanceDirection): boolean {
  return !ledger?.hidden?.includes(direction);
}

/** F3-C4: série mensal do caixa dos títulos (o mês da data do lançamento, já no dia de São Paulo). */
function revenueSeries(ledger: DashboardFinanceSnapshot): DashboardRevenuePoint[] {
  const [receber, pagar] = [sees(ledger, 'receber'), sees(ledger, 'pagar')];
  return ledger.monthly.map((month) => ({ period: month.period, revenue: receber ? reais(month.inCents) : null, expenses: pagar ? reais(month.outCents) : null }));
}

function commercialJourney(resources: Map<DashboardResource, ResourceResult>, finance: ResourceResult | undefined, query: DashboardQuery): DashboardJourneyStage[] {
  const customers = resources.get('customers');
  const whatsapp = resources.get('whatsapp');
  const opportunities = resources.get('opportunities');
  const sales = resources.get('sales');
  const periodCustomers = inRange(customers?.records ?? [], query, 'created');
  const threads = inRange((whatsapp?.records ?? []).filter(isInboxThread), query, 'created');
  const periodOpportunities = inRange(opportunities?.records ?? [], query, 'created');
  const proposals = (opportunities?.records ?? []).filter(isProposal);
  // C8: vendas confirmadas emitidas no período (a fonte já lê só o período; confere de novo pela data).
  const from = zonedDay(query.from, query.timezone);
  const to = zonedDay(query.to, query.timezone);
  const periodSales = (sales?.records ?? []).filter((record) => status(record) === 'confirmada' && string(record, 'issueDate') >= from && string(record, 'issueDate') <= to);
  const ledger = finance?.available ? finance.finance : undefined;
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
    // F3-C4: baixas de títulos a receber no período (sem as estornadas) e o caixa recebido do razão.
    stage('receipts', sees(ledger, 'receber') ? finance : undefined, ledger?.receiptsCount ?? 0, reais(ledger?.receivedCents ?? 0), 'period', '/dashboard/financeiro'),
  ];
}

/** F3-C4: visão financeira do razão (somas em centavos; reais só no fim). */
function financeOverview(ledger: DashboardFinanceSnapshot | undefined): DashboardFinanceOverview {
  if (!ledger) return { status: 'unavailable', notice: null, received: null, receivableForecast: null, receivableOverdue: null, payablesOpen: null, expensesPaid: null, netCashFlow: null, projectedNetFlow: null };
  const [receber, pagar] = [sees(ledger, 'receber'), sees(ledger, 'pagar')];
  const shown = (visible: boolean, cents: number): number | null => (visible ? reais(cents) : null);
  return {
    status: 'available',
    notice: receber && pagar ? null : `Seu perfil não vê as contas a ${receber ? 'pagar' : 'receber'}: esses valores e os saldos vêm vazios.`,
    received: shown(receber, ledger.receivedCents),
    receivableForecast: shown(receber, ledger.receivableForecastCents),
    receivableOverdue: shown(receber, ledger.receivableOverdueCents),
    payablesOpen: shown(pagar, ledger.payablesOpenCents),
    expensesPaid: shown(pagar, ledger.paidCents),
    // Saldo precisa dos dois lados: com um só, sairia pela metade.
    netCashFlow: shown(receber && pagar, addCents([ledger.receivedCents, -ledger.paidCents])),
    projectedNetFlow: shown(receber && pagar, addCents([ledger.receivableForecastCents, -ledger.payableForecastCents])),
  };
}

function serviceOverview(result: ResourceResult | undefined, query: DashboardQuery, now: Date, day: BusinessDay | undefined): DashboardServiceOverview {
  if (!result?.available) return { status: 'unavailable', awaitingTeamResponse: null, inProgress: null, unassigned: null, aboveSla: null, firstResponseAverageMinutes: null, volumeByChannel: [], priorities: [] };
  const threads = result.records.filter(isInboxThread);
  const unresolved = threads.filter((record) => !/resolvid|resolved|closed|fechad/.test(status(record)));
  const awaiting = unresolved.filter((record) => latestMessageAuthor(record) === 'customer');
  const unassigned = unresolved.filter((record) => !string(record, 'assignedTo', 'assignee', 'responsibleId'));
  const aboveSla = unresolved.filter((record) => slaOverdue(record, now, day));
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
      assignee: nullableString(record, 'assignedToName', 'assignee', 'responsibleName'), slaDueAt: slaDueText(record, day), reason,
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

function operationOverview(tasks: ResourceResult | undefined, modules: ResourceResult | undefined, now: Date, day: BusinessDay | undefined): DashboardOperationOverview {
  const open = tasks?.available ? tasks.records.filter((record) => !closedTaskStatuses.has(status(record))) : [];
  return {
    // JUNÇÃO O15 (O15D): "prazo hoje" e "vencidas" no dia da empresa; sem o fuso lido, indisponível (nunca o dia UTC).
    tasks: tasks?.available && day !== undefined ? {
      status: 'available', open: open.length,
      dueToday: open.filter((record) => taskDueDay(record, day.timeZone) === day.today).length,
      overdue: open.filter((record) => taskOverdue(record, now, day)).length,
    } : { status: 'unavailable', open: null, dueToday: null, overdue: null },
    enabledOptionalModules: modules?.available ? modules.records.filter((record) => string(record, 'recordType') === 'module_state' && record.enabled === true).map((record) => string(record, 'moduleId')).filter(Boolean).sort() : [],
  };
}

function inRange(records: DashboardRecord[], query: DashboardQuery, kind: 'created' | 'updated'): DashboardRecord[] {
  return records.filter((record) => { const timestamp = recordDate(record, kind); return timestamp !== undefined && timestamp >= query.from.getTime() && timestamp <= query.to.getTime(); });
}

function isInboxThread(record: DashboardRecord): boolean { return string(record, 'recordType') === 'inbox_thread'; }
function sourceForStage(key: DashboardJourneyStage['key']): DashboardResource { return key === 'contacts' ? 'customers' : key === 'conversations' ? 'whatsapp' : key === 'receipts' ? 'finance' : key === 'sales' ? 'sales' : 'opportunities'; }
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
/** O "hoje" da empresa e o fuso dela (JUNÇÃO O15, O15D). */
type BusinessDay = { today: string; timeZone: string };
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;
const TASK_DUE_KEYS = ['dueAt', 'dueDate', 'deadline'] as const;
/**
 * Instante do prazo. FIX-F6-W4: a hora sem fuso escrito é a da empresa (antes, a do servidor), a mesma regra do resumo operacional
 * dos relatórios (`isTaskOverdue`). Data pura = a meia-noite UTC, só para ordenar; quem decide é o dia da empresa.
 */
function taskDueInstant(record: DashboardRecord, timeZone?: string): number | undefined {
  if (DATE_ONLY.test(string(record, ...TASK_DUE_KEYS))) return dateFrom(record, ...TASK_DUE_KEYS);
  return instantOfLocalText(string(record, ...TASK_DUE_KEYS), timeZone);
}
/**
 * Dia do prazo da tarefa no calendário da empresa: data pura (AAAA-MM-DD) é o próprio dia; instante vira o dia no fuso da empresa
 * (antes era o dia UTC: das 21h às 24h de Brasília o prazo de amanhã contava como "hoje").
 */
function taskDueDay(record: DashboardRecord, timeZone: string): string {
  const raw = string(record, ...TASK_DUE_KEYS);
  if (DATE_ONLY.test(raw)) return raw;
  const value = taskDueInstant(record, timeZone);
  return value === undefined ? '' : zonedDay(new Date(value), timeZone);
}
/** Vencida: data pura antes do dia da empresa (não à meia-noite UTC); instante antes de agora. */
function taskOverdue(record: DashboardRecord, now: Date, day: BusinessDay): boolean {
  const raw = string(record, ...TASK_DUE_KEYS);
  if (DATE_ONLY.test(raw)) return raw < day.today;
  return (taskDueInstant(record, day.timeZone) ?? Number.MAX_SAFE_INTEGER) < now.getTime();
}

/**
 * FIX-F6-W5: prazo de resposta da conversa pela regra das tarefas e da saúde do cliente (`isTaskOverdue`): hora sem fuso escrito é
 * a da empresa (antes, a do servidor) e só o dia vence quando ele acaba.
 */
function slaOverdue(record: DashboardRecord, now: Date, day: BusinessDay | undefined): boolean {
  const raw = string(record, 'slaDueAt');
  // Prazo sem fuso escrito só chega aqui com o fuso lido (`hasLocalSlaDue`): sem ele, o conjunto inteiro fica indisponível.
  if (DATE_ONLY.test(raw)) return day !== undefined && raw < day.today;
  return (instantOfLocalText(raw, day?.timeZone) ?? Number.MAX_SAFE_INTEGER) < now.getTime();
}
/** Prazo só com o dia ou com hora sem fuso escrito: precisa do fuso da empresa. */
function hasLocalSlaDue(record: DashboardRecord): boolean {
  const raw = string(record, 'slaDueAt');
  return isInboxThread(record) && raw !== '' && !/(?:Z|[+-]\d{2}:?\d{2})$/iu.test(raw.replace(DATE_ONLY, ''));
}
function slaDueText(record: DashboardRecord, day: BusinessDay | undefined): string | null {
  const raw = string(record, 'slaDueAt');
  const instant = DATE_ONLY.test(raw) ? dateFrom(record, 'slaDueAt') : instantOfLocalText(raw, day?.timeZone);
  return instant === undefined ? null : new Date(instant).toISOString();
}

function attentionItems(tasks: DashboardRecord[], ledger: DashboardFinanceSnapshot | undefined, automations: DashboardRecord[], now: Date, day: BusinessDay | undefined): DashboardAttentionItem[] {
  const nowMs = now.getTime();
  const taskItems = tasks.flatMap((record): DashboardAttentionItem[] => {
    const dueAt = taskDueInstant(record, day?.timeZone);
    if (closedTaskStatuses.has(status(record)) || dueAt === undefined || dueAt >= nowMs) return [];
    // JUNÇÃO O15 (O15D): prazo de data pura só vence depois do dia da empresa (não à meia-noite UTC, 21h de Brasília); sem o
    // fuso lido, a tarefa de data pura não entra na atenção (nunca "atrasada" no dia errado).
    if (DATE_ONLY.test(string(record, ...TASK_DUE_KEYS)) && (day === undefined || !taskOverdue(record, now, day))) return [];
    // FIX-O16B (T-O15-02): data pura conta dias de CALENDÁRIO da empresa (hoje da empresa − dia do prazo, no mínimo 1); só o
    // prazo com horário (instante) segue contado pelo instante.
    const rawDue = string(record, ...TASK_DUE_KEYS);
    const dateOnly = DATE_ONLY.test(rawDue) && day !== undefined;
    const days = dateOnly ? Math.max(1, calendarDaysBetween(rawDue, day.today)) : overdueDays(dueAt, nowMs);
    return [{
      id: `overdue_task:${record.id}`, kind: 'overdue_task', severity: days >= 7 ? 'critical' : days >= 2 ? 'high' : 'medium',
      title: string(record, 'title', 'name') || 'Tarefa sem título', description: `Tarefa atrasada há ${days} ${days === 1 ? 'dia' : 'dias'}.`,
      // FIX-O17B (T-O16-03): prazo de data pura vai como dia puro (`dueDate`, a tela mostra sem hora e sem fuso) e `dueAt` é o início
      // desse dia no fuso da empresa (nunca a meia-noite UTC, que o navegador mostrava como o dia anterior às 21h).
      dueAt: dateOnly ? zonedInstant(rawDue, 0, day.timeZone).toISOString() : new Date(dueAt).toISOString(), dueDate: dateOnly ? rawDue : null,
      responsible: nullableString(record, 'owner', 'responsibleName', 'assignee'),
      impact: 'Prazo operacional vencido', impactAmount: null, actionLabel: 'Abrir tarefa', actionHref: '/dashboard/tarefas', source: 'tasks', sourceId: record.id,
    }];
  });
  // F3-C4: parcelas a receber vencidas do razão (já filtradas pela visibilidade do perfil e pelo corte de
  // vencida da lista de títulos). O vencimento é o DIA: FIX-O17B (T-O16-02/03) conta dias de calendário da empresa (hoje da empresa
  // − dia do vencimento, no mínimo 1) e manda o dia puro em `dueDate`; `dueAt` é o início desse dia no fuso da empresa. Sem o
  // "hoje" lido não há razão (o conjunto fica indisponível em `summary`), então nenhuma conta usa um dia inventado.
  const financeItems = (ledger?.overdueReceivables ?? []).flatMap((row): DashboardAttentionItem[] => {
    if (day === undefined) return [];
    const dueAt = zonedInstant(row.dueDate, 0, day.timeZone).toISOString();
    const value = reais(row.openCents);
    const days = Math.max(1, calendarDaysBetween(row.dueDate, day.today));
    return [{
      id: `overdue_receivable:${row.installmentId}`, kind: 'overdue_receivable', severity: days >= 30 || row.openCents >= 1_000_000 ? 'critical' : days >= 7 || row.openCents >= 200_000 ? 'high' : 'medium',
      title: row.title.trim() || 'Recebível sem identificação',
      description: `Cobrança vencida há ${days} ${days === 1 ? 'dia' : 'dias'}.`, dueAt, dueDate: row.dueDate,
      responsible: null, impact: `Valor em atraso: ${formatBrl(value)}`, impactAmount: value,
      actionLabel: 'Revisar cobrança', actionHref: '/dashboard/financeiro', source: 'finance', sourceId: row.installmentId,
    }];
  });
  const automationItems = automations.flatMap((record): DashboardAttentionItem[] => {
    if (string(record, 'recordType') !== 'automation_run' || !new Set(['failed', 'dead_letter']).has(status(record))) return [];
    const failedAt = nullableDate(record, 'finishedAt', 'updatedAt');
    return [{
      id: `failed_automation:${record.id}`, kind: 'failed_automation', severity: 'high',
      title: string(record, 'ruleName', 'name', 'title', 'templateKey') || 'Execução de automação sem identificação',
      description: failedAt ? `Falha registrada em ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(failedAt))}.` : 'A execução registrada terminou com falha.',
      dueAt: null, dueDate: null, responsible: nullableString(record, 'responsibleName', 'owner'),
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

/** Dias de calendário entre duas datas AAAA-MM-DD (sem relógio, sem fuso: as duas já estão no calendário da empresa). */
function calendarDaysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000);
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
