import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { businessToday } from '../../../../shared/src/finance.js';

import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { DrizzleFinancePeriodRepository } from './period-lock.repository.js';
import { FinancePeriodError, assertPeriodChange, changedRange, monthEnd, periodPreviewHash } from './period-lock.types.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../ledger/ledger.types.js';
import type { FinancePeriodRepository } from './period-lock.repository.js';
import type { LateFact, LateFactFilter, LateFactViews, PeriodAction, PeriodEvent, PeriodPreview } from './period-lock.types.js';

const EVENT_ID_INFO = 'dz23:fin-period-event:v1';
const HISTORY_LIMIT = 50;
const MONTH_OPTIONS = 12;

export interface FinancePeriodBackend<Tx = unknown> {
  readonly repository: FinancePeriodRepository<Tx>;
  /** `actorId`: quem grava, posto na sessão da transação; o banco só aceita fechar ou reabrir em nome dele. */
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>, actorId?: string): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export type FinancePeriodContext = {
  scope: FinanceScope; actorId: string;
  audit(event: AuditEvent, transaction: DatabaseTransaction | undefined): Promise<void>;
};

export type PeriodState = { closedThrough: string | null; /** O mês seguinte ao fechado, se já terminou. */ nextMonthEnd: string | null;
  /** O que dá para escolher na tela: `month` = fim do mês, `closedThrough` = até onde fica fechado depois. Mais novo primeiro. */
  closeOptions: PeriodOption[]; reopenOptions: PeriodOption[]; history: PeriodEvent[] };
export type PeriodOption = { month: string; closedThrough: string };
export type PeriodChange = { closedThrough: string | null; previewHash: string; reason?: string; idempotencyKey: string };

/**
 * R27 DIN-1 (REQ-F8-140): fechar e reabrir o mês no financeiro. A pessoa vê a prévia (o que há no intervalo) e confirma aquela prévia; se
 * algo mudou no meio, o pedido volta para conferir. A F8 usa este mesmo serviço quando o fechamento contábil fechar o mês.
 */
export class FinancePeriodService<Tx = unknown> {
  constructor(private readonly backend: FinancePeriodBackend<Tx>, private readonly now: () => Date = () => new Date()) {}

  state(scope: FinanceScope): Promise<PeriodState> {
    return this.backend.transaction(scope, async (tx) => {
      const closedThrough = await this.backend.repository.closedThrough(tx, scope);
      const lastEnded = previousMonthEnd(await this.today(tx, scope));
      const next = closedThrough === null ? lastEnded : nextMonthEndOf(closedThrough);
      const closeOptions: PeriodOption[] = [];
      for (let month = lastEnded; closeOptions.length < MONTH_OPTIONS && (closedThrough === null || month > closedThrough); month = previousMonthEnd(month)) closeOptions.push({ month, closedThrough: month });
      const reopenOptions: PeriodOption[] = [];
      for (let month = closedThrough; month !== null && reopenOptions.length < MONTH_OPTIONS; month = previousMonthEnd(month)) reopenOptions.push({ month, closedThrough: previousMonthEnd(month) });
      return { closedThrough, nextMonthEnd: next <= lastEnded ? next : null, closeOptions, reopenOptions, history: await this.backend.repository.listEvents(tx, scope, HISTORY_LIMIT) };
    });
  }

  preview(scope: FinanceScope, action: PeriodAction, to: string | null): Promise<PeriodPreview> {
    return this.backend.transaction(scope, (tx) => this.previewIn(tx, scope, action, to));
  }

  change(context: FinancePeriodContext, action: PeriodAction, input: PeriodChange): Promise<{ event: PeriodEvent; replayed: boolean }> {
    const { scope } = context;
    const reason = input.reason?.trim() || null;
    return this.backend.transaction(scope, async (tx) => {
      await this.backend.repository.lockForChange(tx, scope);
      const existing = await this.backend.repository.findEvent(tx, scope, input.idempotencyKey);
      if (existing) {
        if (existing.action !== action || existing.toThrough !== input.closedThrough || existing.reason !== reason) throw new FinancePeriodError('IDEMPOTENCY_KEY_REUSED');
        return { event: existing, replayed: true };
      }
      const preview = await this.previewIn(tx, scope, action, input.closedThrough);
      if (preview.previewHash !== input.previewHash) throw new FinancePeriodError('FINANCE_PERIOD_CHANGED');
      const event = await this.backend.repository.insertEvent(tx, scope, {
        id: deterministicUuid(EVENT_ID_INFO, [scope.tenantId, scope.companyId, input.idempotencyKey]), action, fromThrough: preview.fromThrough, toThrough: preview.toThrough,
        reason, previewHash: preview.previewHash, idempotencyKey: input.idempotencyKey, createdBy: context.actorId });
      await context.audit({ action: action === 'fechar' ? 'finance.period.close' : 'finance.period.reopen', resource: 'fin_period_locks', recordId: event.id,
        summary: action === 'fechar' ? `Financeiro fechado até ${brDate(event.toThrough!)}` : `Financeiro reaberto depois de ${event.toThrough ? brDate(event.toThrough) : 'nenhum mês fechado'}`,
        before: { closedThrough: event.fromThrough }, after: { closedThrough: event.toThrough, reason, ...preview.summary },
        scope: { tenantId: scope.tenantId, companyId: scope.companyId } }, this.backend.auditTransaction(tx));
      return { event, replayed: false };
    }, context.actorId);
  }

  lateFacts(scope: FinanceScope, views: LateFactViews, filter: LateFactFilter): Promise<{ items: LateFact[]; total: number }> {
    return this.backend.transaction(scope, (tx) => this.backend.repository.listLateFacts(tx, scope, views, filter));
  }

  resolveLateFact(context: FinancePeriodContext, views: LateFactViews, id: string, note: string): Promise<LateFact> {
    const { scope } = context;
    return this.backend.transaction(scope, async (tx) => {
      const before = await this.backend.repository.findLateFact(tx, scope, views, id);
      if (!before) throw new FinancePeriodError('FINANCE_LATE_FACT_NOT_FOUND');
      if (!await this.backend.repository.resolveLateFact(tx, scope, before.id, { resolvedBy: context.actorId, resolvedAt: this.now().toISOString(), note })) {
        throw new FinancePeriodError('FINANCE_LATE_FACT_RESOLVED');
      }
      await context.audit({ action: 'finance.late_fact.resolve', resource: 'fin_late_facts', recordId: before.id, summary: 'Pendência de mês fechado resolvida',
        before: { status: before.status }, after: { status: 'resolvida', note, factDate: before.factDate, postedOn: before.postedOn, amountCents: before.amountCents },
        scope: { tenantId: scope.tenantId, companyId: scope.companyId } }, this.backend.auditTransaction(tx));
      return (await this.backend.repository.findLateFact(tx, scope, views, id))!;
    }, context.actorId);
  }

  private async previewIn(tx: Tx, scope: FinanceScope, action: PeriodAction, to: string | null): Promise<PeriodPreview> {
    const fromThrough = await this.backend.repository.closedThrough(tx, scope);
    assertPeriodChange(action, fromThrough, to, await this.today(tx, scope));
    const preview = { action, fromThrough, toThrough: to, summary: await this.backend.repository.summary(tx, scope, changedRange(action, fromThrough, to)) };
    return { ...preview, previewHash: periodPreviewHash(scope, preview) };
  }

  private async today(tx: Tx, scope: FinanceScope): Promise<string> {
    return businessToday(this.now(), await businessTimeZoneOf(this.backend.repository, tx, scope));
  }
}

const brDate = (day: string) => day.split('-').reverse().join('/');

function previousMonthEnd(today: string): string {
  const [year, month] = today.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(year, month - 1, 0)).toISOString().slice(0, 10);
}

/** Fim do mês seguinte a um fim de mês. */
function nextMonthEndOf(end: string): string {
  const [year, month] = end.split('-').map(Number) as [number, number];
  return monthEnd(new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10));
}

export function postgresFinancePeriodBackend(database: DatabaseService): FinancePeriodBackend<DatabaseTransaction> {
  return { repository: new DrizzleFinancePeriodRepository(), transaction: (scope, work, actorId) => database.withTenantScope({ ...scope, ...(actorId === undefined ? {} : { actorId }) }, work),
    auditTransaction: (tx) => tx };
}
