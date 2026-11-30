import { and, eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { authSessions } from './session.schema.js';

import type { DatabaseService } from '../../database/index.js';
import type { AuthSessionRow } from './session.schema.js';
import type {
  SessionPersistenceClient,
  SessionPersistenceRow,
} from './session.persistence.js';
import type { CreateSessionInput, RevokeSessionInput, UpdateSessionMetadataInput } from './session.types.js';

type WhereExecutor<TRow> = {
  execute(): Promise<TRow[]>;
};

type SelectFromBuilder<TRow> = {
  where(condition: unknown): WhereExecutor<TRow>;
};

type SelectBuilder = {
  from(table: typeof authSessions): SelectFromBuilder<AuthSessionRow>;
};

type InsertBuilder = {
  values(value: Record<string, unknown>): {
    returning(): {
      execute(): Promise<AuthSessionRow[]>;
    };
  };
};

type ReturningExecutor<TRow> = {
  returning(): {
    execute(): Promise<TRow[]>;
  };
};

type UpdateBuilder = {
  set(value: Record<string, unknown>): {
    where(condition: unknown): ReturningExecutor<AuthSessionRow>;
  };
};

type DrizzleSessionClient = {
  select(): SelectBuilder;
  insert(table: typeof authSessions): InsertBuilder;
  update(table: typeof authSessions): UpdateBuilder;
};

export class DrizzleSessionPersistenceClient implements SessionPersistenceClient {
  constructor(private readonly database: DatabaseService) {}

  async insertSession(input: CreateSessionInput): Promise<SessionPersistenceRow> {
    const now = new Date();
    const rows = await this.database.withSessionScope({
      userId: input.userId,
      tenantId: input.tenantId,
    }, async (transaction) => (transaction as unknown as DrizzleSessionClient)
      .insert(authSessions)
      .values({
        id: randomUUID(),
        userId: input.userId,
        tenantId: input.tenantId,
        companyId: input.companyIds[0] ?? null,
        allowedBusinessUnitIds: input.allowedBusinessUnitIds ?? [],
        role: input.role,
        status: 'active',
        refreshTokenHash: null,
        refreshTokenVersion: input.refreshTokenVersion ?? 1,
        deviceLabel: input.metadata?.deviceName ?? input.metadata?.deviceId ?? null,
        ipHash: input.metadata?.ipHash ?? null,
        userAgentHash: input.metadata?.userAgentHash ?? null,
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(input.expiresAt),
      })
      .returning()
      .execute());

    if (!rows[0]) {
      throw new Error('SESSION_WRITE_FAILED');
    }

    return sessionFromRow(rows[0]);
  }

  async findSessionById(sessionId: string): Promise<SessionPersistenceRow | undefined> {
    const rows = await this.database.withSessionScope({ sessionId }, async (transaction) => (transaction as unknown as DrizzleSessionClient)
      .select()
      .from(authSessions)
      .where(eq(authSessions.id, sessionId))
      .execute());

    return rows[0] ? sessionFromRow(rows[0]) : undefined;
  }

  async findRefreshTokenHash(sessionId: string): Promise<string | undefined> {
    const rows = await this.database.withSessionScope({ sessionId }, async (transaction) => (transaction as unknown as DrizzleSessionClient)
      .select()
      .from(authSessions)
      .where(eq(authSessions.id, sessionId))
      .execute());

    return rows[0]?.refreshTokenHash ?? undefined;
  }

  async findPreviousRefreshTokenHash(sessionId: string): Promise<string | undefined> {
    const rows = await this.database.withSessionScope({ sessionId }, async (transaction) => (transaction as unknown as DrizzleSessionClient)
      .select()
      .from(authSessions)
      .where(eq(authSessions.id, sessionId))
      .execute());

    return rows[0]?.previousRefreshTokenHash ?? undefined;
  }

  async revokeSession(input: RevokeSessionInput): Promise<SessionPersistenceRow | undefined> {
    const now = new Date();
    const rows = await this.database.withSessionScope({ sessionId: input.sessionId }, async (transaction) => (transaction as unknown as DrizzleSessionClient)
      .update(authSessions)
      .set({
        status: 'revoked',
        revokedAt: input.revokedAt ? new Date(input.revokedAt) : now,
        updatedAt: now,
      })
      .where(eq(authSessions.id, input.sessionId))
      .returning()
      .execute());

    return rows[0] ? sessionFromRow(rows[0]) : undefined;
  }

  async updateSessionMetadata(input: UpdateSessionMetadataInput): Promise<SessionPersistenceRow | undefined> {
    const now = input.updatedAt ? new Date(input.updatedAt) : new Date();
    const rows = await this.database.withSessionScope({ sessionId: input.sessionId }, async (transaction) => (transaction as unknown as DrizzleSessionClient)
      .update(authSessions)
      .set({
        deviceLabel: input.metadata.deviceName ?? input.metadata.deviceId ?? null,
        ipHash: input.metadata.ipHash ?? null,
        userAgentHash: input.metadata.userAgentHash ?? null,
        updatedAt: now,
      })
      .where(eq(authSessions.id, input.sessionId))
      .returning()
      .execute());

    return rows[0] ? sessionFromRow(rows[0]) : undefined;
  }

  async markRefreshRotated(input: {
    sessionId: string;
    refreshTokenHash?: string;
    expectedRefreshTokenHash?: string;
    refreshTokenVersion?: number;
    rotatedAt?: string;
  }): Promise<SessionPersistenceRow | undefined> {
    // The rotation service already validated the session and supplies the next
    // version. Avoid a second read just to calculate a value we already have.
    // The expected refresh-token hash remains in the UPDATE predicate, so the
    // compare-and-swap protection against concurrent rotation is unchanged.
    const existing = input.refreshTokenVersion === undefined
      ? await this.findSessionById(input.sessionId)
      : undefined;
    const now = new Date();
    const rows = await this.database.withSessionScope({ sessionId: input.sessionId }, async (transaction) => (transaction as unknown as DrizzleSessionClient)
      .update(authSessions)
      .set({
        ...(input.refreshTokenHash
          ? { previousRefreshTokenHash: sql`${authSessions.refreshTokenHash}` }
          : {}),
        ...(input.refreshTokenHash ? { refreshTokenHash: input.refreshTokenHash } : {}),
        refreshTokenVersion: input.refreshTokenVersion ?? (existing?.refreshTokenVersion ?? 0) + 1,
        rotatedAt: input.rotatedAt ? new Date(input.rotatedAt) : now,
        updatedAt: now,
      })
      .where(input.expectedRefreshTokenHash
        ? and(
            eq(authSessions.id, input.sessionId),
            eq(authSessions.refreshTokenHash, input.expectedRefreshTokenHash),
          )
        : eq(authSessions.id, input.sessionId))
      .returning()
      .execute());

    return rows[0] ? sessionFromRow(rows[0]) : undefined;
  }

  async listActiveSessionsByUser(userId: string, tenantId?: string): Promise<SessionPersistenceRow[]> {
    const rows = await this.database.withSessionScope<AuthSessionRow[]>({
      userId,
      ...(tenantId ? { tenantId } : {}),
    }, async (transaction) => (transaction as unknown as DrizzleSessionClient)
      .select()
      .from(authSessions)
      .where(and(
        eq(authSessions.userId, userId),
        eq(authSessions.status, 'active'),
        ...(tenantId ? [eq(authSessions.tenantId, tenantId)] : []),
      ))
      .execute());

    return rows.map(sessionFromRow);
  }

}

function sessionFromRow(row: AuthSessionRow): SessionPersistenceRow {
  return {
    id: row.id,
    userId: row.userId,
    tenantId: row.tenantId,
    companyId: row.companyId,
    allowedBusinessUnitIds: row.allowedBusinessUnitIds,
    role: row.role,
    status: row.status,
    refreshTokenHash: row.refreshTokenHash,
    previousRefreshTokenHash: row.previousRefreshTokenHash,
    refreshTokenVersion: row.refreshTokenVersion,
    deviceLabel: row.deviceLabel,
    ipHash: row.ipHash,
    userAgentHash: row.userAgentHash,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    lastUsedAt: row.lastUsedAt,
    rotatedAt: row.rotatedAt,
  };
}
