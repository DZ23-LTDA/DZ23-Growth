import type { AuditEvent, AuditRequest, AuditSink } from '../../audit-trail/audit-trail.service.js';
import type {
  CompanyScope, ReportScheduleBackend, ReportScheduleRepository, ScheduleMember, StoredDelivery, StoredReservation, StoredSchedule, StoredScheduleEvent,
} from './schedule.repository.js';

/**
 * F6-E1: os envios agendados em memória (testes e app sem banco), com as regras do Postgres que importam ao serviço e à
 * rotina: filtro por inquilino e empresa, chave de idempotência por dono, reserva e entrega únicas por ocorrência e pessoa, e
 * transação "tudo ou nada". As transações rodam uma de cada vez (o papel da trava da linha).
 */
export type InMemoryScheduleTx = { readonly memoria: true };

type Scoped<T> = T & CompanyScope;
type State = { schedules: StoredSchedule[]; events: Array<Scoped<StoredScheduleEvent>>; reservations: Array<Scoped<StoredReservation>>; deliveries: Array<Scoped<StoredDelivery>> };

const inScope = (row: CompanyScope, scope: CompanyScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const memberKey = (scope: CompanyScope, userId: string) => JSON.stringify([scope.tenantId, scope.companyId, userId]);
const newestFirst = (left: { createdAt: string; id: string }, right: { createdAt: string; id: string }) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);

export class InMemoryReportScheduleBackend implements ReportScheduleBackend<InMemoryScheduleTx> {
  private state: State = { schedules: [], events: [], reservations: [], deliveries: [] };
  private readonly membersById = new Map<string, ScheduleMember>();
  private queue: Promise<unknown> = Promise.resolve();
  private deliveryFailure: Error | null = null;

  get schedules(): StoredSchedule[] { return structuredClone(this.state.schedules); }
  get events(): StoredScheduleEvent[] { return structuredClone(this.state.events); }
  get reservations(): StoredReservation[] { return structuredClone(this.state.reservations); }
  get deliveries(): StoredDelivery[] { return structuredClone(this.state.deliveries); }

  /** Vínculo ativo de uma pessoa (`null` tira o vínculo). */
  setMember(scope: CompanyScope, userId: string, member: ScheduleMember | null): void {
    if (member) this.membersById.set(memberKey(scope, userId), { ...member });
    else this.membersById.delete(memberKey(scope, userId));
  }

  /** Teste: a próxima gravação de resultado falha (o processo caiu depois de reservar). */
  failNextDeliveryInsert(error: Error): void {
    this.deliveryFailure = error;
  }

  /** Teste: muda a linha por fora do serviço (configuração diferente da autorizada). */
  tamper(id: string, change: Partial<StoredSchedule>): void {
    this.state.schedules = this.state.schedules.map((row) => (row.id === id ? { ...row, ...structuredClone(change) } : row));
  }

  transaction<T>(_scope: CompanyScope, work: (tx: InMemoryScheduleTx) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const before = structuredClone(this.state);
      try {
        return await work({ memoria: true });
      } catch (error) {
        this.state = before;
        throw error;
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async recordAudit(sink: AuditSink, request: AuditRequest, event: AuditEvent): Promise<void> {
    await sink.record(request, event);
  }

  private find(scope: CompanyScope, matches: (row: StoredSchedule) => boolean): StoredSchedule | null {
    const found = this.state.schedules.find((row) => inScope(row, scope) && matches(row));
    return found ? structuredClone(found) : null;
  }

  readonly repository: ReportScheduleRepository<InMemoryScheduleTx> = {
    insert: async (_tx, row) => {
      if (row.idempotencyKey !== null && this.find(row, (other) => other.ownerId === row.ownerId && other.idempotencyKey === row.idempotencyKey)) return false;
      this.state.schedules.push(structuredClone(row));
      return true;
    },
    findByKey: async (_tx, scope, ownerId, key) => this.find(scope, (row) => row.ownerId === ownerId && row.idempotencyKey === key),
    get: async (_tx, scope, id) => this.find(scope, (row) => row.id === id),
    lock: async (_tx, scope, id) => this.find(scope, (row) => row.id === id),
    list: async (_tx, scope, filter) => structuredClone(this.state.schedules
      .filter((row) => inScope(row, scope) && (filter.visibleTo === undefined || row.ownerId === filter.visibleTo || row.recipients.includes(filter.visibleTo)))
      .sort(newestFirst).slice(0, filter.limit)),
    openByDefinition: async (_tx, scope, definitionId) => structuredClone(this.state.schedules
      .filter((row) => inScope(row, scope) && row.source.kind === 'personalizado' && row.source.definitionId === definitionId && row.status !== 'encerrado')
      .sort(newestFirst).reverse()),
    save: async (_tx, row, previousVersion) => {
      const index = this.state.schedules.findIndex((item) => inScope(item, row) && item.id === row.id && item.version === previousVersion);
      if (index < 0) throw new Error('REPORT_SCHEDULE_ROW_NOT_LOCKED');
      this.state.schedules[index] = structuredClone(row);
    },
    addEvent: async (_tx, scope, event) => { this.state.events.push({ ...event, ...scopeOf(scope) }); },
    members: async (_tx, scope, userIds) => {
      const found = new Map<string, ScheduleMember>();
      for (const userId of userIds) {
        const member = this.membersById.get(memberKey(scope, userId));
        if (member) found.set(userId, { ...member });
      }
      return found;
    },
    due: async (_tx, scope, now, limit) => structuredClone(this.state.schedules
      .filter((row) => inScope(row, scope) && row.status === 'ativo' && row.nextOccurrenceAt !== null && row.nextOccurrenceAt <= now.toISOString())
      .sort((left, right) => (left.nextOccurrenceAt ?? '').localeCompare(right.nextOccurrenceAt ?? '') || left.id.localeCompare(right.id)).slice(0, limit)),
    reserve: async (_tx, scope, row) => {
      if (this.handledBy(scope, row.scheduleId, row.occurrenceKey).has(row.recipientUserId)) return false;
      this.state.reservations.push({ ...row, ...scopeOf(scope) });
      return true;
    },
    insertDelivery: async (_tx, scope, row) => {
      if (this.deliveryFailure) {
        const error = this.deliveryFailure;
        this.deliveryFailure = null;
        throw error;
      }
      const same = (other: StoredReservation | StoredDelivery) => other.scheduleId === row.scheduleId && other.occurrenceKey === row.occurrenceKey && other.recipientUserId === row.recipientUserId;
      if (this.state.deliveries.some((other) => inScope(other, scope) && same(other))) return false;
      if (this.state.reservations.some((other) => inScope(other, scope) && same(other) && other.id !== row.id)) return false;
      this.state.deliveries.push({ ...row, ...scopeOf(scope) });
      return true;
    },
    handled: async (_tx, scope, scheduleId, occurrenceKey) => this.handledBy(scope, scheduleId, occurrenceKey),
    orphans: async (_tx, scope, before, limit) => structuredClone(this.state.reservations
      .filter((row) => inScope(row, scope) && row.createdAt < before.toISOString() && !this.state.deliveries.some((delivery) => inScope(delivery, scope)
        && delivery.scheduleId === row.scheduleId && delivery.occurrenceKey === row.occurrenceKey && delivery.recipientUserId === row.recipientUserId))
      .slice(0, limit)),
    deliveries: async (_tx, scope, scheduleId, filter) => {
      const all = this.state.deliveries
        .filter((row) => inScope(row, scope) && row.scheduleId === scheduleId && (filter.recipient === undefined || row.recipientUserId === filter.recipient)).sort(newestFirst);
      return { total: all.length, items: structuredClone(all.slice(filter.offset, filter.offset + filter.limit)) };
    },
  };

  private handledBy(scope: CompanyScope, scheduleId: string, occurrenceKey: string): Set<string> {
    return new Set([...this.state.reservations, ...this.state.deliveries]
      .filter((row) => inScope(row, scope) && row.scheduleId === scheduleId && row.occurrenceKey === occurrenceKey).map((row) => row.recipientUserId));
  }
}

const scopeOf = (scope: CompanyScope): CompanyScope => ({ tenantId: scope.tenantId, companyId: scope.companyId });
