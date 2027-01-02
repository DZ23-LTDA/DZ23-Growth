import { pgSchema, text, timestamp, uuid, integer } from 'drizzle-orm/pg-core';

/**
 * Outbox de entrega de e-mail do fluxo de contas (reset de senha e OTP).
 *
 * A tabela já existia em produção (2026-11-09) **sem migration no repositório**
 * — deriva de schema. Este arquivo versiona a forma medida no serviço:
 *
 *   id, recipient_email, state, attempt_count, lease_id, lease_expires_at,
 *   next_attempt_at, expires_at, created_at, updated_at, completed_at,
 *   delivery_kind, otp_purpose, otp_challenge_id
 *
 * Estados: `pending` -> `leased` -> `sent` | `ignored` | `failed`.
 * `leased` é a reserva do worker (lease); se ele morre, o lease expira e a
 * linha volta a ser elegível — é o que dá retry sem duplicar entrega.
 */
export const dz23Api = pgSchema('dz23_api');

export const authPasswordResetRequestOutbox = dz23Api.table('auth_password_reset_request_outbox', {
  id: uuid('id').primaryKey().defaultRandom(),
  recipientEmail: text('recipient_email'),
  state: text('state').notNull().default('pending'),
  attemptCount: integer('attempt_count').notNull().default(0),
  leaseId: uuid('lease_id'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  deliveryKind: text('delivery_kind').notNull().default('password_reset'),
  otpPurpose: text('otp_purpose'),
  otpChallengeId: uuid('otp_challenge_id'),
  /** Só no aviso de segurança: o que mudou e em que aparelho. A hora é a de `created_at`. */
  noticeEvent: text('notice_event'),
  noticeDevice: text('notice_device'),
  /** A data que o aviso informa, quando há uma. */
  noticeDueAt: timestamp('notice_due_at', { withTimezone: true }),
});

/** No link de redefinição (`password_reset`), o único `notice_event`: o dono pediu para a pessoa comprovar o e-mail. */
export const EMAIL_PROOF_EVENT = 'email_proof';

export type AuthPasswordResetRequestOutboxRow = typeof authPasswordResetRequestOutbox.$inferSelect;
