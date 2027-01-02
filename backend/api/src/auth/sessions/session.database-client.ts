import { and, eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { authSessions } from './session.schema.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { AuthSessionRow } from './session.schema.js';
import type {
  SessionPersistenceClient,
  SessionPersistenceRow,
} from './session.persistence.js';
import type {
  CreateSessionInput,
  RevokeSessionInput,
  SwitchSessionInput,
  SwitchSessionIssuer,
  UpdateSessionMetadataInput,
} from './session.types.js';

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
    const rows = await this.database.withSessionScope({
      userId: input.userId,
      tenantId: input.tenantId,
    }, async (transaction) => insertSessionRows(transaction as unknown as DrizzleSessionClient, input));

    if (!rows[0]) {
      throw new Error('SESSION_WRITE_FAILED');
    }

    return sessionFromRow(rows[0]);
  }

  /**
   * F1-FIX3 item 5: troca de empresa numa transação só. Escopo de RLS trocado DENTRO da transação:
   * primeiro a sessão atual (revogação condicional), depois o usuário/inquilino novos (inserção),
   * depois a sessão nova (hash do refresh). Uma troca concorrente espera a trava da linha e, quando a
   * primeira confirma, a condição dela já não casa: 0 linhas, nada criado. Qualquer erro (inclusive
   * da emissão do par) desfaz tudo: a sessão atual continua ativa com o mesmo refresh.
   */
  async switchSession<T>(
    input: SwitchSessionInput,
    issue: (row: SessionPersistenceRow, transaction?: DatabaseTransaction) => ReturnType<SwitchSessionIssuer<T>>,
  ): Promise<{ revoked: SessionPersistenceRow; session: SessionPersistenceRow; value: T } | undefined> {
    return this.database.withSessionScope({ sessionId: input.revoke.sessionId }, async (transaction) => {
      const client = transaction as unknown as DrizzleSessionClient & { execute(query: unknown): Promise<unknown> };
      const now = new Date();
      const revokedRows = await client
        .update(authSessions)
        .set({
          status: 'revoked',
          revokedAt: input.revoke.revokedAt ? new Date(input.revoke.revokedAt) : now,
          updatedAt: now,
        })
        .where(and(
          eq(authSessions.id, input.revoke.sessionId),
          eq(authSessions.status, 'active'),
          eq(authSessions.refreshTokenHash, input.revoke.expectedRefreshTokenHash),
        ))
        .returning()
        .execute();
      if (!revokedRows[0]) return undefined;

      await client.execute(sql`
        SELECT
          set_config('dz23.session_id', '', true),
          set_config('dz23.session_user_id', ${input.create.userId}, true),
          set_config('dz23.session_tenant_id', ${input.create.tenantId}, true)
      `);
      const createdRows = await insertSessionRows(client, input.create);
      if (!createdRows[0]) throw new Error('SESSION_WRITE_FAILED');
      const created = sessionFromRow(createdRows[0]);

      // F1-D3: o emissor recebe a transação (a auditoria da troca grava nela).
      const issued = await issue(created, transaction);

      await client.execute(sql`SELECT set_config('dz23.session_id', ${created.id}, true)`);
      const rotatedRows = await client
        .update(authSessions)
        .set({
          refreshTokenHash: issued.refreshTokenHash,
          refreshTokenVersion: issued.refreshTokenVersion,
          rotatedAt: issued.rotatedAt ? new Date(issued.rotatedAt) : now,
          // A troca de empresa não prova nada de novo nem perde o que a sessão já provou.
          secondFactorAt: revokedRows[0].secondFactorAt,
          updatedAt: now,
        })
        .where(eq(authSessions.id, created.id))
        .returning()
        .execute();
      if (!rotatedRows[0]) throw new Error('SESSION_WRITE_FAILED');

      return { revoked: sessionFromRow(revokedRows[0]), session: sessionFromRow(rotatedRows[0]), value: issued.value };
    });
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
      // F1-FIX1: com o hash esperado, a revogação é condicional (só sessão ATIVA e com ESTE refresh).
      .where(input.expectedRefreshTokenHash !== undefined
        ? and(
            eq(authSessions.id, input.sessionId),
            eq(authSessions.status, 'active'),
            eq(authSessions.refreshTokenHash, input.expectedRefreshTokenHash),
          )
        : eq(authSessions.id, input.sessionId))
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

/** Inserção da sessão (login e troca de empresa). `createdAt` só vem da troca (herda o da origem). */
async function insertSessionRows(client: DrizzleSessionClient, input: CreateSessionInput): Promise<AuthSessionRow[]> {
  const now = new Date();
  return client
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
      createdAt: input.createdAt ? new Date(input.createdAt) : now,
      updatedAt: now,
      expiresAt: new Date(input.expiresAt),
    })
    .returning()
    .execute();
}
