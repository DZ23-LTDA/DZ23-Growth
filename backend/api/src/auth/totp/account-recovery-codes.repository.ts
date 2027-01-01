import { sql } from 'drizzle-orm';

import { TotpError } from './totp.types.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { TotpAfterWrite, TotpLockPolicy } from './totp.types.js';

/*
 * CHAVE-1: códigos de recuperação da conta (`public.account_recovery_codes`), que não dependem do aplicativo
 * autenticador. Só o hash de cada código; gastar um código é uma escrita só, então ele vale uma vez.
 */
export type AccountRecoveryCodesRecord = {
  userId: string;
  codesHash: string[];
  generatedAt: Date;
  /** Quando a pessoa usou um destes códigos pela última vez; null: nunca. */
  lastUsedAt: Date | null;
  failedAttempts: number;
  lockedUntil: Date | null;
};

export interface AccountRecoveryCodesRepository {
  find(userId: string): Promise<AccountRecoveryCodesRecord | null>;
  /** Troca a lista inteira: os códigos de antes deixam de valer. A trava por erros continua. */
  replace(userId: string, codesHash: string[], generatedAt: Date): Promise<void>;
  /** Tira o código da lista, só se ele ainda estiver lá. */
  consume(userId: string, codeHash: string, afterWrite?: TotpAfterWrite): Promise<boolean>;
  registerFailure(userId: string, now: Date, policy: TotpLockPolicy): Promise<void>;
  clearFailures(userId: string): Promise<void>;
  remove(userId: string): Promise<void>;
}

export class InMemoryAccountRecoveryCodesRepository implements AccountRecoveryCodesRepository {
  private readonly records = new Map<string, AccountRecoveryCodesRecord>();

  async find(userId: string): Promise<AccountRecoveryCodesRecord | null> {
    const current = this.records.get(userId);
    return current ? { ...current, codesHash: [...current.codesHash] } : null;
  }

  async replace(userId: string, codesHash: string[], generatedAt: Date): Promise<void> {
    const current = this.records.get(userId);
    this.records.set(userId, {
      userId, codesHash: [...codesHash], generatedAt, lastUsedAt: current?.lastUsedAt ?? null, failedAttempts: current?.failedAttempts ?? 0, lockedUntil: current?.lockedUntil ?? null,
    });
  }

  async consume(userId: string, codeHash: string, afterWrite?: TotpAfterWrite): Promise<boolean> {
    const current = this.records.get(userId);
    if (!current?.codesHash.includes(codeHash)) return false;
    await afterWrite?.();
    current.codesHash = current.codesHash.filter((item) => item !== codeHash);
    current.lastUsedAt = new Date(Date.now());
    return true;
  }

  async registerFailure(userId: string, now: Date, policy: TotpLockPolicy): Promise<void> {
    const current = this.records.get(userId);
    if (!current) return;
    current.failedAttempts += 1;
    if (current.failedAttempts < policy.lockAfter) return;
    current.failedAttempts = 0;
    current.lockedUntil = new Date(now.getTime() + policy.lockMs);
  }

  async clearFailures(userId: string): Promise<void> {
    const current = this.records.get(userId);
    if (current) Object.assign(current, { failedAttempts: 0, lockedUntil: null });
  }

  async remove(userId: string): Promise<void> {
    this.records.delete(userId);
  }
}

export class PostgresAccountRecoveryCodesRepository implements AccountRecoveryCodesRepository {
  constructor(private readonly database: DatabaseService) {}

  async find(userId: string): Promise<AccountRecoveryCodesRecord | null> {
    const [row] = await this.run(userId, sql`
      SELECT codes_hash, generated_at, last_used_at, failed_attempts, locked_until
        FROM public.account_recovery_codes WHERE user_id = ${userId}::uuid
    `);
    if (!row) return null;
    return {
      userId,
      codesHash: (row.codes_hash as string[]).map(String),
      generatedAt: new Date(row.generated_at as string),
      lastUsedAt: row.last_used_at ? new Date(row.last_used_at as string) : null,
      failedAttempts: Number(row.failed_attempts),
      lockedUntil: row.locked_until ? new Date(row.locked_until as string) : null,
    };
  }

  async replace(userId: string, codesHash: string[], generatedAt: Date): Promise<void> {
    const literal = `{${codesHash.join(',')}}`;
    await this.run(userId, sql`
      INSERT INTO public.account_recovery_codes (user_id, codes_hash, generated_at)
      VALUES (${userId}::uuid, ${literal}::text[], ${generatedAt.toISOString()}::timestamptz)
      ON CONFLICT (user_id) DO UPDATE
         SET codes_hash = EXCLUDED.codes_hash, generated_at = EXCLUDED.generated_at, updated_at = now()
    `);
  }

  async consume(userId: string, codeHash: string, afterWrite?: TotpAfterWrite): Promise<boolean> {
    const rows = await this.run(userId, sql`
      UPDATE public.account_recovery_codes
         SET codes_hash = pg_catalog.array_remove(codes_hash, ${codeHash}::text), last_used_at = clock_timestamp(), updated_at = now()
       WHERE user_id = ${userId}::uuid AND ${codeHash}::text = ANY (codes_hash)
      RETURNING user_id
    `, afterWrite);
    return rows.length > 0;
  }

  async registerFailure(userId: string, now: Date, policy: TotpLockPolicy): Promise<void> {
    const lockedUntil = new Date(now.getTime() + policy.lockMs).toISOString();
    await this.run(userId, sql`
      UPDATE public.account_recovery_codes
         SET failed_attempts = CASE WHEN failed_attempts + 1 >= ${policy.lockAfter}::integer THEN 0 ELSE failed_attempts + 1 END,
             locked_until = CASE WHEN failed_attempts + 1 >= ${policy.lockAfter}::integer THEN ${lockedUntil}::timestamptz ELSE locked_until END,
             updated_at = now()
       WHERE user_id = ${userId}::uuid
    `);
  }

  async clearFailures(userId: string): Promise<void> {
    await this.run(userId, sql`
      UPDATE public.account_recovery_codes SET failed_attempts = 0, locked_until = NULL, updated_at = now()
       WHERE user_id = ${userId}::uuid AND (failed_attempts <> 0 OR locked_until IS NOT NULL)
    `);
  }

  async remove(userId: string): Promise<void> {
    await this.run(userId, sql`DELETE FROM public.account_recovery_codes WHERE user_id = ${userId}::uuid`);
  }

  private async run(userId: string, query: ReturnType<typeof sql>, afterWrite?: TotpAfterWrite): Promise<Array<Record<string, unknown>>> {
    return this.database.withCredentialUserId(userId, async (transaction: DatabaseTransaction) => {
      const rows = (await transaction.execute(query)).rows as Array<Record<string, unknown>>;
      if (rows.length > 0) await afterWrite?.(transaction);
      return rows;
    });
  }
}

/** Mesma escolha do segundo fator: banco conectado, Postgres; sem banco, memória; em produção sem banco, 503. */
export class SelectingAccountRecoveryCodesRepository implements AccountRecoveryCodesRepository {
  private readonly memory = new InMemoryAccountRecoveryCodesRepository();
  private readonly postgres: PostgresAccountRecoveryCodesRepository;

  constructor(private readonly config: ConfigService, private readonly database: DatabaseService) {
    this.postgres = new PostgresAccountRecoveryCodesRepository(database);
  }

  find(userId: string) { return this.with((repository) => repository.find(userId)); }
  replace(userId: string, codesHash: string[], generatedAt: Date) { return this.with((repository) => repository.replace(userId, codesHash, generatedAt)); }
  consume(userId: string, codeHash: string, afterWrite?: TotpAfterWrite) { return this.with((repository) => repository.consume(userId, codeHash, afterWrite)); }
  registerFailure(userId: string, now: Date, policy: TotpLockPolicy) { return this.with((repository) => repository.registerFailure(userId, now, policy)); }
  clearFailures(userId: string) { return this.with((repository) => repository.clearFailures(userId)); }
  remove(userId: string) { return this.with((repository) => repository.remove(userId)); }

  private async with<T>(operation: (repository: AccountRecoveryCodesRepository) => Promise<T>): Promise<T> {
    const connected = await this.database.health().then((health) => health.status === 'connected').catch(() => false);
    if (!connected && this.config.get('NODE_ENV') !== 'production') return operation(this.memory);
    try {
      if (!connected) throw new Error('DATABASE_NOT_CONNECTED');
      return await operation(this.postgres);
    } catch (error) {
      if (error instanceof TotpError) throw error;
      throw new TotpError('TOTP_UNAVAILABLE', 'Não foi possível conferir o código agora. Tente de novo em instantes.', {}, { cause: error });
    }
  }
}
