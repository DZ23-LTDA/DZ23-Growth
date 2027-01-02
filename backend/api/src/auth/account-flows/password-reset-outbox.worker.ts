import { randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';

import { authPasswordResetRequestOutbox, EMAIL_PROOF_EVENT } from './password-reset-outbox.schema.js';

import type { DatabaseClient } from '../../database/connection/client.js';
import type { AuthPasswordResetRequestOutboxRow } from './password-reset-outbox.schema.js';

/** Resultado do processamento de uma linha do outbox. */
export type OutboxDeliveryOutcome =
  | { status: 'sent' }
  | { status: 'skipped'; reasonCode: string }
  | { status: 'failed'; reasonCode: string; retryable: boolean };

/** `event` e `device` vazios: o aviso sai com o texto geral. */
export type SecurityNoticeDelivery = { to: string; at: Date; event?: string; device?: string; dueAt?: Date };
/** `emailProof`: o dono da empresa pediu, para a pessoa comprovar o e-mail. */
export type ResetLinkDelivery = { to: string; token: string; emailProof?: true };

export interface OutboxEmailDispatcher {
  dispatch(input: ResetLinkDelivery): Promise<{ status: 'sent' | 'skipped' | 'failed'; reasonCode?: string }>;
  /** Aviso de mudança nos dados de acesso (`delivery_kind = 'security_notice'`); sem ele, a linha é ignorada. */
  dispatchSecurityNotice?(input: SecurityNoticeDelivery): Promise<{ status: 'sent' | 'skipped' | 'failed'; reasonCode?: string }>;
}

/** Cria o token de reset para um usuário e devolve o token em claro (só para o e-mail). */
export interface OutboxTokenIssuer {
  issue(input: { recipientEmail: string; now: Date }): Promise<
    | { ok: true; token: string; expiresAt: Date }
    | { ok: false; reasonCode: 'RECIPIENT_NOT_FOUND' | 'TOKEN_ISSUE_FAILED' }
  >;
}

export type OutboxWorkerOptions = {
  /** Quantas linhas por rodada. */
  batchSize: number;
  /** Quanto tempo o lease vale (se o worker morre, a linha volta sozinha). */
  leaseMs: number;
  /** Tentativas antes de marcar `failed`. */
  maxAttempts: number;
  /** Backoff: base * 2^(tentativa-1), com teto. */
  backoffBaseMs: number;
  backoffMaxMs: number;
};

export type OutboxWorkerRunResult = {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  skipped: number;
  leaseLost: number;
};

export type OutboxLogger = {
  info(payload: Record<string, unknown>, message?: string): void;
  warn(payload: Record<string, unknown>, message?: string): void;
  error(payload: Record<string, unknown>, message?: string): void;
};

export const DEFAULT_OUTBOX_WORKER_OPTIONS: OutboxWorkerOptions = {
  batchSize: 10,
  leaseMs: 60_000,
  maxAttempts: 5,
  backoffBaseMs: 30_000,
  backoffMaxMs: 15 * 60_000,
};

/**
 * Worker do outbox de entrega de e-mail do fluxo de contas.
 *
 * Contrato:
 * - roda com o cliente **do scheduler** (`DATABASE_SCHEDULER_URL`), que tem
 *   SELECT/UPDATE no outbox; o cliente do app não tem;
 * - reserva por lease (`state='leased'`, `lease_id`, `lease_expires_at`), com
 *   `FOR UPDATE SKIP LOCKED`: dois workers nunca pegam a mesma linha;
 * - se o processo morre, o lease expira e a linha volta a ser elegível;
 * - falha transitória volta com backoff exponencial; falha definitiva ou
 *   tentativas esgotadas vão para `failed`;
 * - **nunca** loga e-mail, token, hash ou corpo do e-mail.
 */
export class PasswordResetOutboxWorker {
  private readonly options: OutboxWorkerOptions;

  constructor(
    private readonly database: DatabaseClient,
    private readonly email: OutboxEmailDispatcher,
    private readonly tokens: OutboxTokenIssuer,
    private readonly logger: OutboxLogger,
    options: Partial<OutboxWorkerOptions> = {},
  ) {
    this.options = { ...DEFAULT_OUTBOX_WORKER_OPTIONS, ...options };
  }

  /** Backoff exponencial com teto: 30s, 60s, 120s, 240s... até o máximo. */
  backoffFor(attemptCount: number): number {
    const exponent = Math.max(0, attemptCount - 1);
    return Math.min(this.options.backoffBaseMs * 2 ** exponent, this.options.backoffMaxMs);
  }

  /** Uma rodada: reserva até `batchSize` linhas, processa, devolve o placar. */
  async runOnce(now = new Date()): Promise<OutboxWorkerRunResult> {
    const claimed = await this.claim(now);
    const result: OutboxWorkerRunResult = {
      claimed: claimed.length,
      sent: 0,
      retried: 0,
      failed: 0,
      skipped: 0,
      leaseLost: 0,
    };

    for (const row of claimed) {
      const outcome = await this.deliver(row, now);

      if (outcome.status === 'sent') {
        if (await this.markSent(row, now)) result.sent += 1;
        else result.leaseLost += 1;
        continue;
      }

      if (outcome.status === 'skipped') {
        if (await this.markIgnored(row, now, outcome.reasonCode)) result.skipped += 1;
        else result.leaseLost += 1;
        continue;
      }

      const exhausted = row.attemptCount >= this.options.maxAttempts;
      if (!outcome.retryable || exhausted) {
        if (await this.markFailed(row, now, outcome.reasonCode)) result.failed += 1;
        else result.leaseLost += 1;
        continue;
      }

      if (await this.markRetry(row, now, this.backoffFor(row.attemptCount), outcome.reasonCode)) {
        result.retried += 1;
      } else {
        result.leaseLost += 1;
      }
    }

    return result;
  }

  /**
   * Reserva linhas elegíveis. `FOR UPDATE SKIP LOCKED` + a condição dentro do
   * `UPDATE` fazem a reserva atômica: quem chegar segundo não espera, pula.
   */
  private async claim(now: Date): Promise<AuthPasswordResetRequestOutboxRow[]> {
    const leaseId = randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + this.options.leaseMs);

    const rows = await this.database.execute(sql`
      UPDATE dz23_api.auth_password_reset_request_outbox AS outbox
         SET state = 'leased',
             lease_id = ${leaseId}::uuid,
             lease_expires_at = ${leaseExpiresAt},
             attempt_count = outbox.attempt_count + 1,
             updated_at = ${now}
       WHERE outbox.id IN (
         SELECT candidate.id
           FROM dz23_api.auth_password_reset_request_outbox AS candidate
          WHERE candidate.state = 'pending'
            AND candidate.next_attempt_at <= ${now}
            AND candidate.expires_at > ${now}
          ORDER BY candidate.next_attempt_at, candidate.created_at
          LIMIT ${this.options.batchSize}
            FOR UPDATE SKIP LOCKED
       )
      RETURNING outbox.*
    `);

    const list = toRowArray(rows);

    if (list.length > 0) {
      this.logger.info({ event: 'outbox.claimed', count: list.length }, 'outbox rows claimed');
    }

    return list;
  }

  /** Entrega uma linha: cria o token e chama o provedor de e-mail. */
  private async deliver(row: AuthPasswordResetRequestOutboxRow, now: Date): Promise<OutboxDeliveryOutcome> {
    if (row.deliveryKind === 'security_notice' && row.recipientEmail && this.email.dispatchSecurityNotice) {
      return deliveryOutcome(await this.email.dispatchSecurityNotice({
        to: row.recipientEmail,
        at: new Date(row.createdAt),
        ...(row.noticeEvent ? { event: row.noticeEvent } : {}),
        ...(row.noticeDevice ? { device: row.noticeDevice } : {}),
        ...(row.noticeDueAt ? { dueAt: new Date(row.noticeDueAt) } : {}),
      }));
    }

    if (row.deliveryKind !== 'password_reset') {
      // OTP tem outro caminho de entrega; o worker de reset só ignora.
      return { status: 'skipped', reasonCode: 'DELIVERY_KIND_NOT_PASSWORD_RESET' };
    }

    if (!row.recipientEmail) {
      return { status: 'skipped', reasonCode: 'RECIPIENT_MISSING' };
    }

    const issued = await this.tokens.issue({ recipientEmail: row.recipientEmail, now });

    if (!issued.ok) {
      // Destinatário inexistente não é falha de infraestrutura: retentar não
      // resolve, e o estado correto é `ignored`. Só a falha de criação do
      // token (banco) é retentável.
      if (issued.reasonCode === 'RECIPIENT_NOT_FOUND') {
        return { status: 'skipped', reasonCode: issued.reasonCode };
      }

      return { status: 'failed', reasonCode: issued.reasonCode, retryable: true };
    }

    return deliveryOutcome(await this.email.dispatch({
      to: row.recipientEmail, token: issued.token, ...(row.noticeEvent === EMAIL_PROOF_EVENT ? { emailProof: true } : {}),
    }));
  }

  private async markSent(row: AuthPasswordResetRequestOutboxRow, now: Date): Promise<boolean> {
    const updated = await this.updateOwnedRow(row, { state: 'sent', completedAt: now, updatedAt: now, leaseId: null, leaseExpiresAt: null });
    if (!updated) return false;

    this.logger.info({ event: 'outbox.sent', id: row.id }, 'outbox row sent');
    return true;
  }

  private async markIgnored(row: AuthPasswordResetRequestOutboxRow, now: Date, reasonCode: string): Promise<boolean> {
    const updated = await this.updateOwnedRow(row, { state: 'ignored', completedAt: now, updatedAt: now, leaseId: null, leaseExpiresAt: null });
    if (!updated) return false;

    this.logger.warn({ event: 'outbox.ignored', id: row.id, reasonCode }, 'outbox row ignored');
    return true;
  }

  private async markFailed(row: AuthPasswordResetRequestOutboxRow, now: Date, reasonCode: string): Promise<boolean> {
    const updated = await this.updateOwnedRow(row, { state: 'failed', completedAt: now, updatedAt: now, leaseId: null, leaseExpiresAt: null });
    if (!updated) return false;

    this.logger.error({ event: 'outbox.failed', id: row.id, reasonCode }, 'outbox row failed');
    return true;
  }

  private async markRetry(row: AuthPasswordResetRequestOutboxRow, now: Date, delayMs: number, reasonCode: string): Promise<boolean> {
    const nextAttemptAt = new Date(now.getTime() + delayMs);
    const updated = await this.updateOwnedRow(row, {
      state: 'pending',
      nextAttemptAt,
      updatedAt: now,
      leaseId: null,
      leaseExpiresAt: null,
    });
    if (!updated) return false;

    this.logger.warn(
      { event: 'outbox.retry', id: row.id, reasonCode, nextAttemptAt: nextAttemptAt.toISOString() },
      'outbox row scheduled for retry',
    );
    return true;
  }

  /** Só o worker que ainda possui o lease pode concluir a linha. */
  private async updateOwnedRow(row: AuthPasswordResetRequestOutboxRow, values: Record<string, unknown>): Promise<boolean> {
    if (!row.leaseId) {
      this.logger.error({ event: 'outbox.lease_missing', id: row.id }, 'outbox row has no lease');
      return false;
    }

    const rows = await this.database
      .update(authPasswordResetRequestOutbox)
      .set(values)
      .where(and(
        eq(authPasswordResetRequestOutbox.id, row.id),
        eq(authPasswordResetRequestOutbox.leaseId, row.leaseId),
      ))
      .returning()
      .execute();

    if (rows.length === 0) {
      this.logger.warn({ event: 'outbox.lease_lost', id: row.id }, 'outbox row lease no longer owned');
      return false;
    }

    return true;
  }

  /** Devolve leases vencidos para `pending` (worker morto no meio da entrega). */
  async reclaimExpiredLeases(now = new Date()): Promise<number> {
    const rows = await this.database.execute(sql`
      UPDATE dz23_api.auth_password_reset_request_outbox
         SET state = 'pending',
             lease_id = NULL,
             lease_expires_at = NULL,
             updated_at = ${now}
       WHERE state = 'leased'
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at < ${now}
      RETURNING id
    `);

    const count = toRowArray(rows).length;

    if (count > 0) {
      this.logger.warn({ event: 'outbox.lease_reclaimed', count }, 'expired leases reclaimed');
    }

    return count;
  }

  /** Métricas para o healthcheck (contagens por estado, sem PII). */
  async health(now = new Date()): Promise<OutboxHealth> {
    const rows = await this.database.execute(sql`
      SELECT state, count(*)::int AS total, min(next_attempt_at) AS oldest_due
        FROM dz23_api.auth_password_reset_request_outbox
       WHERE state IN ('pending', 'leased', 'failed')
       GROUP BY state
    `);

    const byState: Record<string, number> = {};
    let oldestDue: string | null = null;

    for (const row of toRowArray(rows) as Array<{ state?: string; total?: number; oldest_due?: string | Date | null }>) {
      if (row.state) {
        byState[row.state] = Number(row.total ?? 0);
      }
      if (row.oldest_due) {
        const value = row.oldest_due instanceof Date ? row.oldest_due.toISOString() : String(row.oldest_due);
        if (oldestDue === null || value < oldestDue) {
          oldestDue = value;
        }
      }
    }

    const pending = byState.pending ?? 0;
    const leased = byState.leased ?? 0;
    const failed = byState.failed ?? 0;
    const backlog = pending + leased;
    const overdue = oldestDue !== null && new Date(oldestDue) <= new Date(now.getTime() - 5 * 60_000);

    return {
      ok: !overdue,
      pending,
      leased,
      failed,
      backlog,
      oldestDue,
      checkedAt: now.toISOString(),
    };
  }
}

function deliveryOutcome(delivery: { status: 'sent' | 'skipped' | 'failed'; reasonCode?: string }): OutboxDeliveryOutcome {
  if (delivery.status === 'sent') return { status: 'sent' };
  if (delivery.status === 'skipped') return { status: 'skipped', reasonCode: delivery.reasonCode ?? 'EMAIL_PROVIDER_NOT_CONFIGURED' };
  return { status: 'failed', reasonCode: delivery.reasonCode ?? 'EMAIL_PROVIDER_FAILED', retryable: true };
}

export type OutboxHealth = {
  ok: boolean;
  pending: number;
  leased: number;
  failed: number;
  backlog: number;
  oldestDue: string | null;
  checkedAt: string;
};

/**
 * O `execute(sql)` do drizzle devolve o resultado do driver (`{ rows }`) com as
 * colunas **cruas** do banco: `recipient_email`, `delivery_kind`,
 * `attempt_count`. O worker trabalha com o tipo camelCase.
 *
 * Sem este mapeamento, `row.recipientEmail` fica `undefined`, o `deliver`
 * conclui "sem destinatário" e a linha termina `ignored` com o e-mail nunca
 * enviado -- bug real, encontrado pelo teste de integração (o teste unitário
 * fingia as linhas em camelCase, o banco não).
 */
function toRowArray(result: unknown): Array<AuthPasswordResetRequestOutboxRow> {
  const rows = extractRows(result);
  return rows.map(toOutboxRow);
}

function extractRows(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) {
    return result as Array<Record<string, unknown>>;
  }

  if (result && typeof result === 'object' && 'rows' in result) {
    const rows = (result as { rows?: unknown }).rows;
    return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
  }

  return [];
}

function toOutboxRow(raw: Record<string, unknown>): AuthPasswordResetRequestOutboxRow {
  return {
    id: String(raw.id),
    recipientEmail: (raw.recipient_email ?? null) as string | null,
    state: String(raw.state),
    attemptCount: Number(raw.attempt_count ?? 0),
    leaseId: (raw.lease_id ?? null) as string | null,
    leaseExpiresAt: (raw.lease_expires_at ?? null) as Date | null,
    nextAttemptAt: raw.next_attempt_at as Date,
    expiresAt: raw.expires_at as Date,
    createdAt: raw.created_at as Date,
    updatedAt: raw.updated_at as Date,
    completedAt: (raw.completed_at ?? null) as Date | null,
    deliveryKind: String(raw.delivery_kind ?? 'password_reset'),
    otpPurpose: (raw.otp_purpose ?? null) as string | null,
    otpChallengeId: (raw.otp_challenge_id ?? null) as string | null,
    noticeEvent: (raw.notice_event ?? null) as string | null,
    noticeDevice: (raw.notice_device ?? null) as string | null,
    noticeDueAt: (raw.notice_due_at ?? null) as Date | null,
  };
}
