import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { authSessionAuditEvents } from './auth-session-audit.schema.js';

import type { DatabaseService } from '../../database/index.js';
import type { AuthSessionAuditRow } from './auth-session-audit.schema.js';
import type { RecentUserEvents } from './auth-session-audit.types.js';
import type {
  AuthSessionAuditPersistenceClient,
  AuthSessionAuditPersistenceRecordInput,
  AuthSessionAuditPersistenceRow,
} from './auth-session-audit.persistence.js';

type WhereExecutor<TRow> = {
  execute(): Promise<TRow[]>;
  orderBy(...columns: unknown[]): { limit(count: number): { execute(): Promise<TRow[]> } };
};

type SelectFromBuilder<TRow> = {
  where(condition: unknown): WhereExecutor<TRow>;
};

type SelectBuilder = {
  from(table: typeof authSessionAuditEvents): SelectFromBuilder<AuthSessionAuditRow>;
};

type InsertBuilder = {
  values(value: Record<string, unknown>): {
    returning(): {
      execute(): Promise<AuthSessionAuditRow[]>;
    };
  };
};

type DrizzleAuthSessionAuditClient = {
  select(): SelectBuilder;
  insert(table: typeof authSessionAuditEvents): InsertBuilder;
};

export class DrizzleAuthSessionAuditPersistenceClient implements AuthSessionAuditPersistenceClient {
  constructor(private readonly database: DatabaseService) {}

  async insertEvent(input: AuthSessionAuditPersistenceRecordInput): Promise<AuthSessionAuditPersistenceRow> {
    const rows = await this.database.withAuthSessionAuditScope({
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
    }, async (transaction) => (transaction as unknown as DrizzleAuthSessionAuditClient)
      .insert(authSessionAuditEvents)
      .values({
        id: randomUUID(),
        userId: input.userId ?? null,
        tenantId: input.tenantId ?? null,
        companyId: input.companyId ?? null,
        sessionId: input.sessionId ?? null,
        action: input.action,
        status: input.status,
        reasonCode: input.reasonCode ?? null,
        requestId: input.requestId ?? null,
        ipHash: input.ipHash ?? null,
        userAgentHash: input.userAgentHash ?? null,
        createdAt: input.createdAt ?? new Date(),
      })
      .returning()
      .execute());

    if (!rows[0]) {
      throw new Error('AUTH_SESSION_AUDIT_WRITE_FAILED');
    }

    return eventFromRow(rows[0]);
  }

  async listBySession(sessionId: string): Promise<AuthSessionAuditPersistenceRow[]> {
    const rows = await this.database.withAuthSessionAuditScope({ sessionId }, async (transaction) => (transaction as unknown as DrizzleAuthSessionAuditClient)
      .select()
      .from(authSessionAuditEvents)
      .where(eq(authSessionAuditEvents.sessionId, sessionId))
      .execute());

    return rows.map(eventFromRow);
  }

  async listByUser(userId: string, recent?: RecentUserEvents): Promise<AuthSessionAuditPersistenceRow[]> {
    const rows = await this.database.withAuthSessionAuditScope({ userId }, async (transaction) => {
      const events = (transaction as unknown as DrizzleAuthSessionAuditClient).select().from(authSessionAuditEvents);
      if (!recent) return events.where(eq(authSessionAuditEvents.userId, userId)).execute();
      return events
        .where(and(
          eq(authSessionAuditEvents.userId, userId),
          or(isNull(authSessionAuditEvents.tenantId), eq(authSessionAuditEvents.tenantId, recent.tenantId)),
          inArray(authSessionAuditEvents.action, [...recent.actions]),
        ))
        .orderBy(desc(authSessionAuditEvents.createdAt), desc(authSessionAuditEvents.id))
        .limit(recent.limit)
        .execute();
    });

    return rows.map(eventFromRow);
  }

  async listByTenant(tenantId: string): Promise<AuthSessionAuditPersistenceRow[]> {
    const rows = await this.database.withAuthSessionAuditScope({ tenantId }, async (transaction) => (transaction as unknown as DrizzleAuthSessionAuditClient)
      .select()
      .from(authSessionAuditEvents)
      .where(eq(authSessionAuditEvents.tenantId, tenantId))
      .execute());

    return rows.map(eventFromRow);
  }

}

function eventFromRow(row: AuthSessionAuditRow): AuthSessionAuditPersistenceRow {
  return {
    id: row.id,
    userId: row.userId,
    tenantId: row.tenantId,
    companyId: row.companyId,
    sessionId: row.sessionId,
    action: row.action,
    status: row.status,
    reasonCode: row.reasonCode,
    requestId: row.requestId,
    ipHash: row.ipHash,
    userAgentHash: row.userAgentHash,
    createdAt: row.createdAt,
  };
}
