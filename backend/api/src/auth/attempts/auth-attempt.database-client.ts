import { and, eq, gte } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { authLoginAttempts } from './auth-attempt.schema.js';

import type { DatabaseService } from '../../database/index.js';
import type { AuthLoginAttemptRow } from './auth-attempt.schema.js';
import type {
  AuthAttemptPersistenceClient,
  AuthAttemptPersistenceRecordInput,
  AuthAttemptPersistenceRow,
} from './auth-attempt.persistence.js';

type WhereExecutor<TRow> = {
  execute(): Promise<TRow[]>;
};

type SelectFromBuilder<TRow> = {
  where(condition: unknown): WhereExecutor<TRow>;
};

type SelectBuilder = {
  from(table: typeof authLoginAttempts): SelectFromBuilder<AuthLoginAttemptRow>;
};

type InsertBuilder = {
  values(value: Record<string, unknown>): {
    returning(): {
      execute(): Promise<AuthLoginAttemptRow[]>;
    };
  };
};

type DrizzleAuthAttemptClient = {
  select(): SelectBuilder;
  insert(table: typeof authLoginAttempts): InsertBuilder;
};

export class DrizzleAuthAttemptPersistenceClient implements AuthAttemptPersistenceClient {
  constructor(private readonly database: DatabaseService) {}

  async insertAttempt(input: AuthAttemptPersistenceRecordInput): Promise<AuthAttemptPersistenceRow> {
    const rows = await this.database.withLoginEmailHash(input.emailHash, async (client) => (
      (client as unknown as DrizzleAuthAttemptClient)
        .insert(authLoginAttempts)
        .values({
          id: randomUUID(),
          emailHash: input.emailHash,
          tenantId: input.tenantId ?? null,
          userId: input.userId ?? null,
          ipHash: input.ipHash ?? null,
          userAgentHash: input.userAgentHash ?? null,
          status: input.status,
          reasonCode: input.reasonCode ?? null,
          createdAt: input.createdAt ?? new Date(),
        })
        .returning()
        .execute()
    ));

    if (!rows[0]) {
      throw new Error('AUTH_ATTEMPT_WRITE_FAILED');
    }

    return attemptFromRow(rows[0]);
  }

  async countRecentFailures(input: { emailHash: string; since: Date }): Promise<number> {
    const rows = await this.database.withLoginEmailHash(input.emailHash, async (client) => (
      (client as unknown as DrizzleAuthAttemptClient)
        .select()
        .from(authLoginAttempts)
        .where(and(
          eq(authLoginAttempts.emailHash, input.emailHash),
          // Só o erro da pessoa conta: a recusa durante o bloqueio não o prolonga.
          eq(authLoginAttempts.status, 'failed'),
          gte(authLoginAttempts.createdAt, input.since),
        ))
        .execute()
    ));

    return rows.length;
  }

  async markSuccess(input: { emailHash: string; createdAt?: Date }): Promise<void> {
    await this.insertAttempt({
      emailHash: input.emailHash,
      status: 'success',
      reasonCode: 'LOGIN_SUCCESS',
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    });
  }
}

function attemptFromRow(row: AuthLoginAttemptRow): AuthAttemptPersistenceRow {
  return {
    id: row.id,
    emailHash: row.emailHash,
    tenantId: row.tenantId,
    userId: row.userId,
    ipHash: row.ipHash,
    userAgentHash: row.userAgentHash,
    status: row.status,
    reasonCode: row.reasonCode,
    createdAt: row.createdAt,
  };
}
