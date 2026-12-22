/**
 * F5-B4 (ADR-0007 §2.8): rotina `reservas-expiradas` (worker de operações da F5-B3; a linha de junção vai em
 * `scheduler/operations-jobs.ts`). Por empresa: lê (sem trava) as reservas ATIVAS vencidas no relógio injetado
 * (`expires_at < agora`), no máximo `limit` por rodada, e expira CADA UMA na sua transação (T2 da reserva → T5),
 * com a trilha `inventory.reservation.expired` na mesma transação. Idempotente: a reserva já expirada, consumida ou
 * liberada no meio não baixa o reservado de novo. Erro isolado por reserva (as outras seguem); se alguma falhou, a rotina
 * termina com `InventoryReservationExpiryDegradedError` (saúde degradada, sem laço apertado: a marca de frequência fica).
 */
import { computeAuditChanges, DrizzleAuditTrailRepository } from '../../audit-trail/index.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { PostgresInventoryHoldRepository } from './reservation.repository.js';
import { InventoryReservationService, RESERVATION_EXPIRY_ACTOR } from './reservation.service.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { LedgerSqlClient } from '../ledger/index.js';
import type { InventoryHoldRepository } from './reservation.repository.js';
import type { HoldAuditWriter, InventoryScope } from './reservation.types.js';

export const INVENTORY_RESERVATION_EXPIRY_JOB = 'reservas-expiradas';
export const INVENTORY_RESERVATION_EXPIRY_EVERY_MS = 5 * 60_000;
/** Teto por rodada por empresa (o resto fica para a próxima). */
export const INVENTORY_RESERVATION_EXPIRY_BATCH = 500;

export interface ReservationExpiryRuntime<Tx> {
  repository: InventoryHoldRepository<Tx>;
  service: InventoryReservationService<Tx>;
  /** Uma transação da empresa por chamada (cada reserva na sua). */
  runInScope<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Trilha da empresa da rodada (na transação de cada expiração). */
  audit?(scope: InventoryScope): HoldAuditWriter<Tx>;
}

export interface ReservationExpiryReport {
  scope: InventoryScope;
  due: number;
  expired: number;
  skipped: number;
  failed: Array<{ reservationId: string; code: string }>;
  /** Havia mais vencidas que o teto: a próxima rodada continua. */
  more: boolean;
}

export class InventoryReservationExpiryDegradedError extends FinanceJobDegradedError {
  constructor(readonly report: ReservationExpiryReport) {
    super('INVENTORY_RESERVATION_EXPIRY_DEGRADED',
      `A rotina de reservas expiradas não conseguiu expirar ${report.failed.length} reserva(s); as outras foram expiradas. Veja o log da rotina.`);
    this.name = 'InventoryReservationExpiryDegradedError';
  }
}

/** Uma rodada para UMA empresa (relógio injetado). Nunca lança por uma reserva: junta as falhas no relatório. */
export async function runExpiredReservations<Tx>(runtime: ReservationExpiryRuntime<Tx>, scope: InventoryScope, at: Date,
  limit = INVENTORY_RESERVATION_EXPIRY_BATCH): Promise<ReservationExpiryReport> {
  const due = await runtime.runInScope(scope, (tx) => runtime.repository.dueReservations(tx, scope, at.toISOString(), limit + 1));
  const batch = due.slice(0, limit);
  const report: ReservationExpiryReport = { scope, due: batch.length, expired: 0, skipped: 0, failed: [], more: due.length > limit };
  const options = runtime.audit ? { audit: runtime.audit(scope) } : {};
  for (const id of batch) {
    try {
      const expired = await runtime.runInScope(scope, (tx) => runtime.service.expireOne(tx, scope, RESERVATION_EXPIRY_ACTOR, id, at, options));
      if (expired) report.expired += 1;
      else report.skipped += 1;
    } catch (error) {
      report.failed.push({ reservationId: id, code: (error as { code?: string }).code ?? 'ERRO' });
    }
  }
  return report;
}

/** A rotina do worker de operações (uma empresa por rodada, como as do financeiro). */
export function createExpiredReservationsJob<Tx>(runtime: (ctx: FinanceJobContext) => ReservationExpiryRuntime<Tx> | null): FinanceJob {
  return {
    name: INVENTORY_RESERVATION_EXPIRY_JOB,
    everyMs: INVENTORY_RESERVATION_EXPIRY_EVERY_MS,
    async run(ctx) {
      const built = runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      const report = await runExpiredReservations(built, { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId }, ctx.now);
      if (report.failed.length > 0) throw new InventoryReservationExpiryDegradedError(report);
      return { processed: report.expired + report.skipped, failed: 0 };
    },
  };
}

/**
 * Trilha do sistema na MESMA transação da expiração (sem requisição: a linha é montada aqui, ator
 * `sistema:reservas-expiradas`, tipo `system`). Grava pela transação recebida (nunca abre conexão).
 */
export function systemReservationAudit(database: DatabaseService): (scope: InventoryScope) => HoldAuditWriter<LedgerSqlClient> {
  const trail = new DrizzleAuditTrailRepository(database);
  return (scope) => async (event: AuditEvent, tx: LedgerSqlClient) => {
    await trail.insertInTransaction(tx as DatabaseTransaction, {
      tenantId: scope.tenantId, companyId: scope.companyId, actorId: RESERVATION_EXPIRY_ACTOR, actorKind: 'system', action: event.action, resource: event.resource,
      recordId: event.recordId ?? null, summary: event.summary, changes: computeAuditChanges(event.before, event.after), requestId: null, ipHash: null,
    });
  };
}

/** Monta a rotina com o Postgres do processo (dz23_app, RLS da empresa da rodada). */
export function postgresReservationExpiryRuntime(database: DatabaseService, now?: () => Date): ReservationExpiryRuntime<LedgerSqlClient> {
  const repository = new PostgresInventoryHoldRepository();
  return {
    repository,
    service: new InventoryReservationService<LedgerSqlClient>(repository, now ? { now } : {}),
    runInScope: (scope, work) => database.withTenantScope(scope, work),
    audit: systemReservationAudit(database),
  };
}
