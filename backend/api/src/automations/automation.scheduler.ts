import { businessToday } from '../../../shared/src/finance.js';
import { DEFAULT_BUSINESS_TIME_ZONE, checkedTimeZone } from '../companies/business-time-zone.js';
import { overdueCutoff } from '../finance/ledger/ledger.types.js';

import type { AutomationScope, AutomationEventResult } from './automation.types.js';
import type { AutomationService } from './automation.service.js';
import type { WorkspaceRecordData, WorkspaceRecordListResult, WorkspaceRecordResource } from '../workspace-records/index.js';
import type { SchedulerLeaseCoordinator, SchedulerLeaseExecution } from '../scheduling/index.js';

type SchedulerRecords = {
  listAutomationScopes(): Promise<AutomationScope[]>;
  list(input: AutomationScope & { resource: WorkspaceRecordResource; page: number; pageSize: number }): Promise<WorkspaceRecordListResult>;
};

/**
 * F2-I2: o funil (oportunidades) e os contratos recorrentes vivem no domínio novo (`crm_opportunities`,
 * `sales_contracts`), não em `workspace_records`. O agendador só lê o que precisa para decidir.
 * Sem esta fonte, os eventos comerciais não geram candidato (falha fechada).
 */
export type SchedulerCommercialSource = {
  /** Oportunidades abertas da empresa (`id`, `status`, `updatedAt`, `isDemo`). */
  openOpportunities(scope: AutomationScope): Promise<Array<Record<string, unknown>>>;
  /** Contratos recorrentes ativos da empresa (`id`, `status`, `billing.end`). */
  activeContracts(scope: AutomationScope): Promise<Array<Record<string, unknown>>>;
  /**
   * F3-C4: parcelas a receber VENCIDAS do razão (`fin_installments`: `id` da parcela, `direction`, `status`,
   * `dueDate`, `dunningPaused`). Sem este método, `receivable.overdue` não gera candidato (falha fechada).
   */
  overdueReceivables?(scope: AutomationScope): Promise<Array<Record<string, unknown>>>;
  /**
   * JUNÇÃO O15 (O15D): o fuso de negócio da empresa (`companies.timezone`) para o dia da janela de repetição e o corte de
   * vencida. Sem este método, `America/Sao_Paulo` (o padrão da empresa), nunca o dia UTC.
   */
  businessTimeZone?(scope: AutomationScope): Promise<string>;
};

type SchedulerLogger = {
  error(context: Record<string, unknown>, message: string): void;
};

export type AutomationSchedulerSummary = {
  scopes: number;
  candidates: number;
  successfulRuns: number;
  failedRuns: number;
  duplicates: number;
};

const eventResources = {
  'appointment.confirmation_due': 'calendar',
} as const satisfies Record<string, WorkspaceRecordResource>;

/** F2-I2: eventos lidos do domínio novo (funil e contratos recorrentes). F3-C4: títulos vencidos do razão. */
const commercialEvents = {
  'lead.follow_up_due': 'openOpportunities',
  'contract.renewal_due': 'activeContracts',
  'receivable.overdue': 'overdueReceivables',
} as const satisfies Record<string, keyof SchedulerCommercialSource>;

export class AutomationScheduler {
  private timer: NodeJS.Timeout | undefined;
  private bootstrapTimer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly records: SchedulerRecords,
    private readonly automation: AutomationService,
    private readonly logger: SchedulerLogger,
    private readonly intervalMs = 15 * 60_000,
    private readonly leases?: SchedulerLeaseCoordinator,
    private readonly commercial?: SchedulerCommercialSource,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.safeRun(), this.intervalMs);
    this.timer.unref();
    this.bootstrapTimer = setTimeout(() => void this.safeRun(), 10_000);
    this.bootstrapTimer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.bootstrapTimer) clearTimeout(this.bootstrapTimer);
    this.timer = undefined;
    this.bootstrapTimer = undefined;
  }

  async runOnce(now = new Date(), lease?: SchedulerLeaseExecution): Promise<AutomationSchedulerSummary> {
    const scopes = await this.records.listAutomationScopes();
    const summary: AutomationSchedulerSummary = { scopes: scopes.length, candidates: 0, successfulRuns: 0, failedRuns: 0, duplicates: 0 };
    for (const scope of scopes) {
      await lease?.checkpoint();
      const rules = (await this.automation.listRules(scope)).filter((rule) => rule.status === 'active' && rule.trigger.type === 'schedule' && rule.executor.kind === 'native_backend');
      const events = [...new Set(rules.map((rule) => rule.trigger.event))];
      if (events.length === 0) continue;
      // JUNÇÃO O15 (O15D): o dia da janela de repetição é o da EMPRESA (antes, o dia UTC: das 21h às 24h de Brasília já era
      // amanhã e a mesma regra rodava duas vezes no mesmo dia da empresa). Fuso ilegível: a empresa fica fora desta passada
      // (nunca roda no dia errado).
      const today = await this.businessDayOf(scope, now);
      if (today === undefined) continue;
      for (const event of events) {
        const records = await this.candidatesSource(scope, event);
        if (!records) continue;
        const candidates = records.filter((record) => scheduledCandidate(event, record, now, today));
        summary.candidates += candidates.length;
        for (const candidate of candidates) {
          await lease?.checkpoint();
          const entityId = stringValue(candidate.id);
          if (!entityId) continue;
          const result = await this.automation.executeEvent(scope, {
            event,
            idempotencyKey: `scheduler:${event}:${entityId}:${today}`,
            payload: { entityId },
            actorId: 'automation-scheduler',
          });
          mergeResult(summary, result);
        }
      }
    }
    return summary;
  }

  async runScheduledOnce(now = new Date()): Promise<AutomationSchedulerSummary | undefined> {
    if (!this.leases) throw new Error('AUTOMATION_SCHEDULER_LEASE_REQUIRED');
    const result = await this.leases.run('automation-scheduler', async (lease) => this.runOnce(now, lease));
    return result.acquired ? result.value : undefined;
  }

  private async businessDayOf(scope: AutomationScope, now: Date): Promise<string | undefined> {
    try {
      const timeZone = this.commercial?.businessTimeZone ? checkedTimeZone(await this.commercial.businessTimeZone(scope)) : DEFAULT_BUSINESS_TIME_ZONE;
      return businessToday(now, timeZone);
    } catch (error) {
      this.logger.error({ err: error, tenantId: scope.tenantId, companyId: scope.companyId }, 'automation scheduler: company time zone unreadable; company skipped');
      return undefined;
    }
  }

  private async candidatesSource(scope: AutomationScope, event: string): Promise<Array<Record<string, unknown>> | undefined> {
    const commercial = commercialEvents[event as keyof typeof commercialEvents];
    if (commercial) {
      const read = this.commercial?.[commercial];
      return read ? read.call(this.commercial, scope) : [];
    }
    const resource = eventResources[event as keyof typeof eventResources];
    return resource ? this.listAll(scope, resource) : undefined;
  }

  private async listAll(scope: AutomationScope, resource: WorkspaceRecordResource): Promise<WorkspaceRecordData[]> {
    const items: WorkspaceRecordData[] = [];
    for (let page = 1; page <= 100; page += 1) {
      const result = await this.records.list({ ...scope, resource, page, pageSize: 100 });
      items.push(...result.items);
      if (items.length >= result.total || result.items.length === 0) break;
    }
    return items;
  }

  private async safeRun(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.runScheduledOnce();
    } catch (error) {
      this.logger.error({ err: error }, 'automation scheduler sweep failed');
    } finally {
      this.running = false;
    }
  }
}

/** `today`: o dia da empresa (AAAA-MM-DD), que quem chama informa; sem ele, o da empresa sem fuso gravado (o padrão do produto). */
export function scheduledCandidate(event: string, record: Record<string, unknown>, now: Date, today: string = businessToday(now, DEFAULT_BUSINESS_TIME_ZONE)): boolean {
  if (event === 'lead.follow_up_due') {
    // F2-I2: oportunidade do funil (CrmOpportunity): só aberta e real, sem atualização há 48 h.
    if (record.status !== 'aberta' || record.isDemo === true) return false;
    const lastUpdate = dateValue(record.updatedAt ?? record.createdAt);
    return Boolean(lastUpdate && lastUpdate.getTime() <= now.getTime() - 48 * 60 * 60_000);
  }
  if (event === 'receivable.overdue') {
    // F3-C4: parcela a receber do razão, aberta ou parcial, com a cobrança não pausada, vencida pelo MESMO
    // corte da lista de títulos (vencimento em dia sem expediente só vence depois do próximo dia útil).
    if (record.direction !== 'receber' || (record.status !== 'aberta' && record.status !== 'parcial') || record.dunningPaused === true) return false;
    const dueDate = stringValue(record.dueDate);
    return Boolean(dueDate && /^\d{4}-\d{2}-\d{2}$/u.test(dueDate) && dueDate <= overdueCutoff(today));
  }
  if (event === 'appointment.confirmation_due') {
    if (stringValue(record.status) !== 'agendado') return false;
    const startAt = dateValue(record.startAt);
    return Boolean(startAt && startAt.getTime() >= now.getTime() && startAt.getTime() <= now.getTime() + 24 * 60 * 60_000);
  }
  if (event === 'contract.renewal_due') {
    // F2-I2: contrato recorrente ativo que termina por data nos próximos 30 dias.
    if (record.status !== 'ativo') return false;
    const billing = record.billing && typeof record.billing === 'object' ? record.billing as { end?: unknown } : {};
    const end = billing.end && typeof billing.end === 'object' ? billing.end as { mode?: unknown; date?: unknown } : {};
    if (end.mode !== 'ate_data') return false;
    const endAt = dateValue(end.date);
    return Boolean(endAt && endAt.getTime() >= now.getTime() && endAt.getTime() <= now.getTime() + 30 * 24 * 60 * 60_000);
  }
  return false;
}

function mergeResult(summary: AutomationSchedulerSummary, result: AutomationEventResult): void {
  if (result.duplicate) summary.duplicates += 1;
  summary.successfulRuns += result.successfulRuns;
  summary.failedRuns += result.failedRuns;
}

function dateValue(value: unknown): Date | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
