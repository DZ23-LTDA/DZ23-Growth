import { sql } from 'drizzle-orm';

import { TotpError } from './totp.types.js';
import { TOTP_CHALLENGE_MAX_ATTEMPTS, TOTP_PERIOD_SECONDS, TOTP_WINDOW_STEPS } from './totp.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type {
  TotpChallengeRecord,
  TotpLockPolicy,
  TotpLoginContext,
  TotpRecord,
  TotpAfterWrite,
  TotpRepository,
} from './totp.types.js';

/*
 * F1-E3: guarda do 2FA. Em memória (testes e desenvolvimento sem banco) e no Postgres
 * (`public.user_totp` e `public.user_totp_challenges`, RLS por `dz23.credential_user_id`, o mesmo
 * escopo de `user_credentials`). As operações que decidem segurança são atômicas no banco:
 * avançar o passo, consumir código de recuperação e consumir o desafio.
 */

export class InMemoryTotpRepository implements TotpRepository {
  private readonly records = new Map<string, TotpRecord>();
  private readonly challenges = new Map<string, TotpChallengeRecord>();

  async find(userId: string): Promise<TotpRecord | null> {
    return this.snapshot(userId);
  }

  async savePending(userId: string, secretEncrypted: Buffer, _now: Date): Promise<boolean> {
    const current = this.records.get(userId);
    if (current?.confirmedAt) return false;
    this.records.set(userId, {
      userId,
      secretEncrypted: Buffer.from(secretEncrypted),
      confirmedAt: null,
      recoveryCodesHash: [],
      lastUsedStep: null,
      lastUsedAt: null,
      failedAttempts: current?.failedAttempts ?? 0,
      lockedUntil: current?.lockedUntil ?? null,
    });
    return true;
  }

  async confirm(userId: string, input: { recoveryCodesHash: string[]; step: number; now: Date }, afterWrite?: TotpAfterWrite): Promise<boolean> {
    const current = this.records.get(userId);
    if (!current || current.confirmedAt) return false;
    await afterWrite?.();
    this.records.set(userId, {
      ...current,
      confirmedAt: new Date(input.now),
      recoveryCodesHash: [...input.recoveryCodesHash],
      lastUsedStep: input.step,
      lastUsedAt: new Date(Date.now()),
    });
    return true;
  }

  async remove(userId: string, afterWrite?: TotpAfterWrite): Promise<void> {
    await afterWrite?.();
    this.records.delete(userId);
    for (const [id, challenge] of this.challenges) if (challenge.userId === userId) this.challenges.delete(id);
  }

  async cancelChallenges(userId: string): Promise<void> {
    for (const [id, challenge] of this.challenges) if (challenge.userId === userId) this.challenges.delete(id);
  }

  async takeRecoveryCodes(userId: string): Promise<string[]> {
    const current = this.records.get(userId);
    const codes = current?.recoveryCodesHash ?? [];
    if (current) current.recoveryCodesHash = [];
    return codes;
  }

  async advanceStep(userId: string, step: number): Promise<boolean> {
    const current = this.records.get(userId);
    if (!current || (current.lastUsedStep !== null && current.lastUsedStep >= step)) return false;
    current.lastUsedStep = step;
    current.lastUsedAt = new Date(Date.now());
    return true;
  }

  async consumeRecoveryCode(userId: string, codeHash: string, afterWrite?: TotpAfterWrite): Promise<boolean> {
    const current = this.records.get(userId);
    if (!current || !current.recoveryCodesHash.includes(codeHash)) return false;
    await afterWrite?.();
    current.recoveryCodesHash = current.recoveryCodesHash.filter((item) => item !== codeHash);
    current.lastUsedAt = new Date(Date.now());
    return true;
  }

  async removeWithRecoveryCode(userId: string, codeHash: string, afterWrite?: TotpAfterWrite): Promise<string[] | false> {
    const current = this.records.get(userId);
    if (!current?.confirmedAt || !current.recoveryCodesHash.includes(codeHash)) return false;
    // Como na transação do Postgres: se o afterWrite falhar, nada muda (nem o código é gasto).
    await afterWrite?.();
    this.records.delete(userId);
    for (const [id, challenge] of this.challenges) if (challenge.userId === userId) this.challenges.delete(id);
    return current.recoveryCodesHash.filter((item) => item !== codeHash);
  }

  async registerFailure(userId: string, now: Date, policy: TotpLockPolicy): Promise<void> {
    const current = this.records.get(userId);
    if (!current) return;
    const failures = current.failedAttempts + 1;
    if (failures >= policy.lockAfter) {
      current.failedAttempts = 0;
      current.lockedUntil = new Date(now.getTime() + policy.lockMs);
    } else {
      current.failedAttempts = failures;
    }
  }

  async clearFailures(userId: string): Promise<void> {
    const current = this.records.get(userId);
    if (!current) return;
    current.failedAttempts = 0;
    current.lockedUntil = null;
  }

  async createChallenge(record: Omit<TotpChallengeRecord, 'attempts' | 'consumedAt'>): Promise<void> {
    this.challenges.set(record.id, {
      ...record,
      context: structuredClone(record.context),
      attempts: 0,
      consumedAt: null,
    });
  }

  async findChallenge(userId: string, tokenHash: string): Promise<TotpChallengeRecord | null> {
    for (const challenge of this.challenges.values()) {
      if (challenge.userId === userId && challenge.tokenHash === tokenHash) {
        return { ...challenge, context: structuredClone(challenge.context) };
      }
    }
    return null;
  }

  async registerChallengeFailure(userId: string, challengeId: string): Promise<number> {
    const challenge = this.challenges.get(challengeId);
    if (!challenge || challenge.userId !== userId) return TOTP_CHALLENGE_MAX_ATTEMPTS;
    challenge.attempts = Math.min(challenge.attempts + 1, TOTP_CHALLENGE_MAX_ATTEMPTS);
    return challenge.attempts;
  }

  async consumeChallenge(userId: string, challengeId: string, now: Date, maxAttempts: number): Promise<boolean> {
    const challenge = this.challenges.get(challengeId);
    if (
      !challenge
      || challenge.userId !== userId
      || challenge.consumedAt
      || challenge.expiresAt.getTime() <= now.getTime()
      || challenge.attempts >= maxAttempts
    ) {
      return false;
    }
    challenge.consumedAt = new Date(now);
    return true;
  }

  /** Cópia do que está guardado (para testes conferirem o que fica em repouso). */
  snapshot(userId: string): TotpRecord | null {
    const current = this.records.get(userId);
    if (!current) return null;
    return {
      ...current,
      secretEncrypted: Buffer.from(current.secretEncrypted),
      recoveryCodesHash: [...current.recoveryCodesHash],
    };
  }

  /** Só para testes: grava um registro como está. */
  forceRecord(record: TotpRecord): void {
    this.records.set(record.userId, { ...record, secretEncrypted: Buffer.from(record.secretEncrypted) });
  }
}

type Row = Record<string, unknown>;

export class PostgresTotpRepository implements TotpRepository {
  constructor(private readonly database: DatabaseService) {}

  async find(userId: string): Promise<TotpRecord | null> {
    const rows = await this.run(userId, sql`
      SELECT user_id::text AS user_id, secret_encrypted, confirmed_at, recovery_codes_hash,
             last_used_step, last_used_at, failed_attempts, locked_until
        FROM public.user_totp
       WHERE user_id = ${userId}::uuid
    `);
    const row = rows[0];
    return row ? toRecord(row) : null;
  }

  async savePending(userId: string, secretEncrypted: Buffer, now: Date): Promise<boolean> {
    const rows = await this.run(userId, sql`
      INSERT INTO public.user_totp AS current (user_id, secret_encrypted, created_at, updated_at)
      VALUES (${userId}::uuid, ${secretEncrypted}, ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz)
      ON CONFLICT (user_id) DO UPDATE
         SET secret_encrypted = EXCLUDED.secret_encrypted,
             recovery_codes_hash = '{}'::text[],
             last_used_step = NULL,
             last_used_at = NULL,
             updated_at = EXCLUDED.updated_at
       WHERE current.confirmed_at IS NULL
      RETURNING user_id
    `);
    return rows.length > 0;
  }

  async confirm(userId: string, input: { recoveryCodesHash: string[]; step: number; now: Date }, afterWrite?: TotpAfterWrite): Promise<boolean> {
    const rows = await this.runWith(userId, afterWrite, sql`
      UPDATE public.user_totp
         SET confirmed_at = ${input.now.toISOString()}::timestamptz,
             recovery_codes_hash = ${textArrayLiteral(input.recoveryCodesHash)}::text[],
             last_used_step = ${input.step}::bigint,
             last_used_at = clock_timestamp(),
             updated_at = ${input.now.toISOString()}::timestamptz
       WHERE user_id = ${userId}::uuid AND confirmed_at IS NULL
      RETURNING user_id
    `);
    return rows.length > 0;
  }

  async remove(userId: string, afterWrite?: TotpAfterWrite): Promise<void> {
    // F1-D3: os dois DELETE e a auditoria numa transação só.
    await this.database.withCredentialUserId(userId, async (transaction) => {
      await transaction.execute(sql`DELETE FROM public.user_totp_challenges WHERE user_id = ${userId}::uuid`);
      await transaction.execute(sql`DELETE FROM public.user_totp WHERE user_id = ${userId}::uuid`);
      await afterWrite?.(transaction);
    });
  }

  async cancelChallenges(userId: string): Promise<void> {
    await this.run(userId, sql`DELETE FROM public.user_totp_challenges WHERE user_id = ${userId}::uuid`);
  }

  async takeRecoveryCodes(userId: string): Promise<string[]> {
    // A linha fica presa até o fim: um código que está sendo gasto agora não volta a valer.
    const rows = await this.run(userId, sql`
      WITH current AS (
        SELECT user_id, recovery_codes_hash FROM public.user_totp WHERE user_id = ${userId}::uuid FOR UPDATE
      )
      UPDATE public.user_totp AS totp SET recovery_codes_hash = '{}'::text[], updated_at = now()
        FROM current WHERE totp.user_id = current.user_id
      RETURNING current.recovery_codes_hash AS codes
    `);
    return rows[0] ? (rows[0].codes as string[]).map(String) : [];
  }

  async advanceStep(userId: string, step: number): Promise<boolean> {
    const rows = await this.run(userId, sql`
      UPDATE public.user_totp
         SET last_used_step = ${step}::bigint, last_used_at = clock_timestamp(), updated_at = now()
       WHERE user_id = ${userId}::uuid AND (last_used_step IS NULL OR last_used_step < ${step}::bigint)
      RETURNING user_id
    `);
    return rows.length > 0;
  }

  async consumeRecoveryCode(userId: string, codeHash: string, afterWrite?: TotpAfterWrite): Promise<boolean> {
    const rows = await this.runWith(userId, afterWrite, sql`
      UPDATE public.user_totp
         SET recovery_codes_hash = pg_catalog.array_remove(recovery_codes_hash, ${codeHash}::text),
             last_used_at = clock_timestamp(), updated_at = now()
       WHERE user_id = ${userId}::uuid AND ${codeHash}::text = ANY (recovery_codes_hash)
      RETURNING user_id
    `);
    return rows.length > 0;
  }

  async removeWithRecoveryCode(userId: string, codeHash: string, afterWrite?: TotpAfterWrite): Promise<string[] | false> {
    // F1-FIX7 item 7: o código só é gasto se o 2FA for desligado (mesma transação, com a auditoria).
    return this.database.withCredentialUserId(userId, async (transaction) => {
      const result = await transaction.execute(sql`
        DELETE FROM public.user_totp
         WHERE user_id = ${userId}::uuid
           AND confirmed_at IS NOT NULL
           AND ${codeHash}::text = ANY (recovery_codes_hash)
        RETURNING pg_catalog.array_remove(recovery_codes_hash, ${codeHash}::text) AS codes
      `);
      const [removed] = result.rows as Row[];
      if (!removed) return false;
      await transaction.execute(sql`DELETE FROM public.user_totp_challenges WHERE user_id = ${userId}::uuid`);
      await afterWrite?.(transaction);
      return (removed.codes as string[]).map(String);
    });
  }

  async registerFailure(userId: string, now: Date, policy: TotpLockPolicy): Promise<void> {
    const lockedUntil = new Date(now.getTime() + policy.lockMs).toISOString();
    await this.run(userId, sql`
      UPDATE public.user_totp
         SET failed_attempts = CASE WHEN failed_attempts + 1 >= ${policy.lockAfter}::integer THEN 0 ELSE failed_attempts + 1 END,
             locked_until = CASE WHEN failed_attempts + 1 >= ${policy.lockAfter}::integer THEN ${lockedUntil}::timestamptz ELSE locked_until END,
             updated_at = now()
       WHERE user_id = ${userId}::uuid
    `);
  }

  async clearFailures(userId: string): Promise<void> {
    await this.run(userId, sql`
      UPDATE public.user_totp
         SET failed_attempts = 0, locked_until = NULL, updated_at = now()
       WHERE user_id = ${userId}::uuid AND (failed_attempts <> 0 OR locked_until IS NOT NULL)
    `);
  }

  async createChallenge(record: Omit<TotpChallengeRecord, 'attempts' | 'consumedAt'>): Promise<void> {
    // Limpeza oportunista dos desafios velhos do próprio usuário (sem job à parte).
    await this.run(record.userId, sql`
      DELETE FROM public.user_totp_challenges
       WHERE user_id = ${record.userId}::uuid AND (expires_at < now() OR consumed_at IS NOT NULL)
    `);
    await this.run(record.userId, sql`
      INSERT INTO public.user_totp_challenges (id, user_id, token_hash, login_context, expires_at)
      VALUES (${record.id}::uuid, ${record.userId}::uuid, ${record.tokenHash}, ${JSON.stringify(record.context)}::jsonb,
              ${record.expiresAt.toISOString()}::timestamptz)
    `);
  }

  async findChallenge(userId: string, tokenHash: string): Promise<TotpChallengeRecord | null> {
    const rows = await this.run(userId, sql`
      SELECT id::text AS id, user_id::text AS user_id, token_hash, login_context, attempts, expires_at, consumed_at
        FROM public.user_totp_challenges
       WHERE user_id = ${userId}::uuid AND token_hash = ${tokenHash}
    `);
    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      userId: String(row.user_id),
      tokenHash: String(row.token_hash),
      context: row.login_context as TotpLoginContext,
      attempts: Number(row.attempts),
      expiresAt: toDate(row.expires_at)!,
      consumedAt: toDate(row.consumed_at),
    };
  }

  async registerChallengeFailure(userId: string, challengeId: string): Promise<number> {
    const rows = await this.run(userId, sql`
      UPDATE public.user_totp_challenges
         SET attempts = LEAST(attempts + 1, ${TOTP_CHALLENGE_MAX_ATTEMPTS}::integer)
       WHERE id = ${challengeId}::uuid AND user_id = ${userId}::uuid
      RETURNING attempts
    `);
    return rows[0] ? Number(rows[0].attempts) : TOTP_CHALLENGE_MAX_ATTEMPTS;
  }

  async consumeChallenge(userId: string, challengeId: string, now: Date, maxAttempts: number): Promise<boolean> {
    const rows = await this.run(userId, sql`
      UPDATE public.user_totp_challenges
         SET consumed_at = ${now.toISOString()}::timestamptz
       WHERE id = ${challengeId}::uuid AND user_id = ${userId}::uuid AND consumed_at IS NULL
         AND expires_at > ${now.toISOString()}::timestamptz AND attempts < ${maxAttempts}::integer
      RETURNING id
    `);
    return rows.length > 0;
  }

  private async run(userId: string, query: ReturnType<typeof sql>): Promise<Row[]> {
    const result = await this.database.withCredentialUserId(userId, (transaction) => transaction.execute(query));
    return result.rows as Row[];
  }

  /** F1-D3: a escrita e, se ela mudou alguma linha, o `afterWrite`, na mesma transação. */
  private async runWith(userId: string, afterWrite: TotpAfterWrite | undefined, query: ReturnType<typeof sql>): Promise<Row[]> {
    return this.database.withCredentialUserId(userId, async (transaction) => {
      const result = await transaction.execute(query);
      const rows = result.rows as Row[];
      if (rows.length > 0) await afterWrite?.(transaction);
      return rows;
    });
  }
}

/**
 * Escolhe a guarda a cada chamada, no padrão das fábricas de `auth/`: banco conectado → Postgres;
 * sem banco fora de produção → memória; sem banco em produção → falha fechada (503), nunca login
 * sem o segundo fator.
 */
export class SelectingTotpRepository implements TotpRepository {
  private readonly memory = new InMemoryTotpRepository();
  private readonly postgres: PostgresTotpRepository;

  constructor(private readonly config: ConfigService, private readonly database: DatabaseService) {
    this.postgres = new PostgresTotpRepository(database);
  }

  find(userId: string) { return this.with((repository) => repository.find(userId)); }
  savePending(userId: string, secretEncrypted: Buffer, now: Date) {
    return this.with((repository) => repository.savePending(userId, secretEncrypted, now));
  }
  confirm(userId: string, input: { recoveryCodesHash: string[]; step: number; now: Date }, afterWrite?: TotpAfterWrite) {
    return this.with((repository) => repository.confirm(userId, input, afterWrite));
  }
  remove(userId: string, afterWrite?: TotpAfterWrite) { return this.with((repository) => repository.remove(userId, afterWrite)); }
  cancelChallenges(userId: string) { return this.with((repository) => repository.cancelChallenges(userId)); }
  takeRecoveryCodes(userId: string) { return this.with((repository) => repository.takeRecoveryCodes(userId)); }
  advanceStep(userId: string, step: number) { return this.with((repository) => repository.advanceStep(userId, step)); }
  consumeRecoveryCode(userId: string, codeHash: string, afterWrite?: TotpAfterWrite) {
    return this.with((repository) => repository.consumeRecoveryCode(userId, codeHash, afterWrite));
  }
  removeWithRecoveryCode(userId: string, codeHash: string, afterWrite?: TotpAfterWrite) {
    return this.with((repository) => repository.removeWithRecoveryCode(userId, codeHash, afterWrite));
  }
  registerFailure(userId: string, now: Date, policy: TotpLockPolicy) {
    return this.with((repository) => repository.registerFailure(userId, now, policy));
  }
  clearFailures(userId: string) { return this.with((repository) => repository.clearFailures(userId)); }
  createChallenge(record: Omit<TotpChallengeRecord, 'attempts' | 'consumedAt'>) {
    return this.with((repository) => repository.createChallenge(record));
  }
  findChallenge(userId: string, tokenHash: string) {
    return this.with((repository) => repository.findChallenge(userId, tokenHash));
  }
  registerChallengeFailure(userId: string, challengeId: string) {
    return this.with((repository) => repository.registerChallengeFailure(userId, challengeId));
  }
  consumeChallenge(userId: string, challengeId: string, now: Date, maxAttempts: number) {
    return this.with((repository) => repository.consumeChallenge(userId, challengeId, now, maxAttempts));
  }

  private async with<T>(operation: (repository: TotpRepository) => Promise<T>): Promise<T> {
    const connected = await this.database.health()
      .then((health) => health.status === 'connected')
      .catch(() => false);
    if (connected) {
      try {
        return await operation(this.postgres);
      } catch (error) {
        if (error instanceof TotpError) throw error;
        throw unavailable(error);
      }
    }
    if (this.config.get('NODE_ENV') !== 'production') return operation(this.memory);
    throw unavailable();
  }
}

function unavailable(cause?: unknown): TotpError {
  return new TotpError(
    'TOTP_UNAVAILABLE',
    'A verificação em duas etapas está indisponível agora. Tente de novo em alguns minutos.',
    {},
    cause === undefined ? undefined : { cause },
  );
}

function toRecord(row: Row): TotpRecord {
  const secret = row.secret_encrypted;
  const lastUsedStep = row.last_used_step === null || row.last_used_step === undefined ? null : Number(row.last_used_step);
  return {
    userId: String(row.user_id),
    secretEncrypted: Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret ?? ''), 'utf8'),
    confirmedAt: toDate(row.confirmed_at),
    recoveryCodesHash: Array.isArray(row.recovery_codes_hash) ? row.recovery_codes_hash.map(String) : [],
    lastUsedStep,
    // Código usado antes de existir a coluna do horário: vale o último instante em que ele ainda era aceito.
    lastUsedAt: toDate(row.last_used_at) ?? (lastUsedStep === null ? null : new Date((lastUsedStep + 1 + TOTP_WINDOW_STEPS) * TOTP_PERIOD_SECONDS * 1000)),
    failedAttempts: Number(row.failed_attempts ?? 0),
    lockedUntil: toDate(row.locked_until),
  };
}

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(String(value));
}

/** Os hashes são hexadecimais (sem vírgula, aspas ou chave), então o literal de array é seguro. */
function textArrayLiteral(values: string[]): string {
  for (const value of values) if (!/^[0-9a-f]{64}$/u.test(value)) throw new Error('TOTP_RECOVERY_HASH_INVALID');
  return `{${values.join(',')}}`;
}
