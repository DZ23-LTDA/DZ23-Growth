import { randomUUID } from 'node:crypto';

import { and, eq, gt, lt, ne, sql } from 'drizzle-orm';

import {
  authClaimTokens,
  authOtpChallenges,
  authPasswordResetTokens,
  authTeamInvitations,
} from './account-flow.schema.js';

import type { DatabaseService } from '../../database/index.js';
import type { DatabaseClient, DatabaseTransaction } from '../../database/connection/client.js';
import type {
  AuthClaimTokenRow,
  AuthOtpChallengeRow,
  AuthPasswordResetTokenRow,
  AuthTeamInvitationRow,
} from './account-flow.schema.js';
import type {
  AccountFlowPersistenceClient,
  ClaimTokenPersistenceRow,
  OtpChallengePersistenceRow,
  PasswordResetTokenPersistenceRow,
  TeamInvitationPersistenceRow,
} from './account-flow.persistence.js';
import type {
  CreateClaimTokenInput,
  CreateOtpChallengeInput,
  CreatePasswordResetTokenInput,
  CreateTeamInvitationInput,
} from './account-flow.types.js';

type WhereExecutor = {
  execute(): Promise<unknown[]>;
};

type SelectFromBuilder = {
  where(condition: unknown): WhereExecutor;
};

type SelectBuilder = {
  from(table: unknown): SelectFromBuilder;
};

type ReturningExecutor = {
  returning(): {
    execute(): Promise<unknown[]>;
  };
};

type InsertValuesBuilder = ReturningExecutor & {
  onConflictDoUpdate(value: {
    target: unknown;
    set: Record<string, unknown>;
  }): ReturningExecutor;
};

type InsertBuilder = {
  values(value: Record<string, unknown>): InsertValuesBuilder;
};

type UpdateBuilder = {
  set(value: Record<string, unknown>): {
    where(condition: unknown): ReturningExecutor;
  };
};

type DrizzleAccountFlowClient = {
  select(): SelectBuilder;
  insert(table: unknown): InsertBuilder;
  update(table: unknown): UpdateBuilder;
};

export class DrizzleAccountFlowPersistenceClient implements AccountFlowPersistenceClient {
  constructor(
    private readonly database: DatabaseService,
    private readonly dbClient: DatabaseClient = database.getClient(),
  ) {}

  async createPasswordResetToken(input: CreatePasswordResetTokenInput): Promise<PasswordResetTokenPersistenceRow> {
    const now = new Date();
    return this.withPasswordResetScope({ tokenHash: input.tokenHash, userId: input.userId }, async (client) => {
      const rows = await client
        .insert(authPasswordResetTokens)
        .values({
          id: randomUUID(),
          userId: input.userId,
          tokenHash: input.tokenHash,
          status: 'pending',
          attempts: 0,
          maxAttempts: input.maxAttempts,
          expiresAt: input.expiresAt,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .execute();

      return passwordResetFromRow(expectRow<AuthPasswordResetTokenRow>(rows));
    });
  }

  async revokePendingPasswordResetTokensForUser(userId: string, revokedAt: Date): Promise<number> {
    return this.withPasswordResetScope({ userId }, async (client) => {
      const rows = await client
        .update(authPasswordResetTokens)
        .set({
          status: 'revoked',
          revokedAt,
          updatedAt: revokedAt,
        })
        .where(and(
          eq(authPasswordResetTokens.userId, userId),
          eq(authPasswordResetTokens.status, 'pending'),
        ))
        .returning()
        .execute();

      return rows.length;
    });
  }

  async findPasswordResetTokenByHash(tokenHash: string): Promise<PasswordResetTokenPersistenceRow | undefined> {
    return this.withPasswordResetScope({ tokenHash }, async (client) => {
      const rows = await client
        .select()
        .from(authPasswordResetTokens)
        .where(eq(authPasswordResetTokens.tokenHash, tokenHash))
        .execute();

      return rows[0] ? passwordResetFromRow(rows[0] as AuthPasswordResetTokenRow) : undefined;
    });
  }

  async incrementPasswordResetAttempts(tokenHash: string): Promise<PasswordResetTokenPersistenceRow | undefined> {
    const now = new Date();

    return this.withPasswordResetScope({ tokenHash }, async (client) => {
      const rows = await client
        .update(authPasswordResetTokens)
        .set({
          attempts: sql`${authPasswordResetTokens.attempts} + 1`,
          updatedAt: now,
        })
        .where(and(
          eq(authPasswordResetTokens.tokenHash, tokenHash),
          eq(authPasswordResetTokens.status, 'pending'),
          gt(authPasswordResetTokens.expiresAt, now),
          lt(authPasswordResetTokens.attempts, authPasswordResetTokens.maxAttempts),
        ))
        .returning()
        .execute();

      return rows[0] ? passwordResetFromRow(rows[0] as AuthPasswordResetTokenRow) : undefined;
    });
  }

  async consumePasswordResetToken(tokenHash: string, consumedAt: Date): Promise<PasswordResetTokenPersistenceRow | undefined> {
    return this.withPasswordResetScope({ tokenHash }, async (client) => {
      const rows = await client
        .update(authPasswordResetTokens)
        .set({
          status: 'consumed',
          consumedAt,
          updatedAt: consumedAt,
        })
        .where(and(
          eq(authPasswordResetTokens.tokenHash, tokenHash),
          eq(authPasswordResetTokens.status, 'pending'),
          gt(authPasswordResetTokens.expiresAt, consumedAt),
        ))
        .returning()
        .execute();

      return rows[0] ? passwordResetFromRow(rows[0] as AuthPasswordResetTokenRow) : undefined;
    });
  }

  async revokePasswordResetToken(tokenHash: string, revokedAt: Date): Promise<PasswordResetTokenPersistenceRow | undefined> {
    return this.withPasswordResetScope({ tokenHash }, async (client) => {
      const rows = await client
        .update(authPasswordResetTokens)
        .set({
          status: 'revoked',
          revokedAt,
          updatedAt: revokedAt,
        })
        .where(eq(authPasswordResetTokens.tokenHash, tokenHash))
        .returning()
        .execute();

      return rows[0] ? passwordResetFromRow(rows[0] as AuthPasswordResetTokenRow) : undefined;
    });
  }

  async createOtpChallenge(input: CreateOtpChallengeInput): Promise<OtpChallengePersistenceRow> {
    const now = new Date();
    const rows = await this.client()
      .insert(authOtpChallenges)
      .values({
        id: randomUUID(),
        emailHash: input.emailHash,
        purpose: input.purpose,
        otpHash: input.otpHash,
        status: 'pending',
        attempts: 0,
        maxAttempts: input.maxAttempts,
        expiresAt: input.expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .execute();

    return otpFromRow(expectRow<AuthOtpChallengeRow>(rows));
  }

  async findLatestOtpChallenge(input: { emailHash: string; purpose: string }): Promise<OtpChallengePersistenceRow | undefined> {
    const rows = await this.client()
      .select()
      .from(authOtpChallenges)
      .where(and(
        eq(authOtpChallenges.emailHash, input.emailHash),
        eq(authOtpChallenges.purpose, input.purpose),
      ))
      .execute();
    const latest = (rows as AuthOtpChallengeRow[])
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];

    return latest ? otpFromRow(latest) : undefined;
  }

  async incrementOtpAttempts(challengeId: string): Promise<OtpChallengePersistenceRow | undefined> {
    const now = new Date();

    const rows = await this.client()
      .update(authOtpChallenges)
      .set({
        attempts: sql`${authOtpChallenges.attempts} + 1`,
        updatedAt: now,
      })
      .where(and(
        eq(authOtpChallenges.id, challengeId),
        eq(authOtpChallenges.status, 'pending'),
        gt(authOtpChallenges.expiresAt, now),
        lt(authOtpChallenges.attempts, authOtpChallenges.maxAttempts),
      ))
      .returning()
      .execute();

    return rows[0] ? otpFromRow(rows[0] as AuthOtpChallengeRow) : undefined;
  }

  async consumeOtpChallenge(challengeId: string, consumedAt: Date): Promise<OtpChallengePersistenceRow | undefined> {
    const rows = await this.client()
      .update(authOtpChallenges)
      .set({
        status: 'consumed',
        consumedAt,
        updatedAt: consumedAt,
      })
      .where(and(
        eq(authOtpChallenges.id, challengeId),
        eq(authOtpChallenges.status, 'pending'),
        gt(authOtpChallenges.expiresAt, consumedAt),
      ))
      .returning()
      .execute();

    return rows[0] ? otpFromRow(rows[0] as AuthOtpChallengeRow) : undefined;
  }

  async revokeOtpChallenge(challengeId: string, revokedAt: Date): Promise<OtpChallengePersistenceRow | undefined> {
    const rows = await this.client()
      .update(authOtpChallenges)
      .set({
        status: 'revoked',
        revokedAt,
        updatedAt: revokedAt,
      })
      .where(eq(authOtpChallenges.id, challengeId))
      .returning()
      .execute();

    return rows[0] ? otpFromRow(rows[0] as AuthOtpChallengeRow) : undefined;
  }

  async createClaimToken(input: CreateClaimTokenInput): Promise<ClaimTokenPersistenceRow> {
    const now = new Date();
    const rows = await this.withAccountTokenScope(input.tokenHash, { tenantId: input.tenantId, companyId: input.companyId }, (client) => client
      .insert(authClaimTokens)
      .values({
        id: randomUUID(),
        tokenHash: input.tokenHash,
        tenantId: input.tenantId,
        companyId: input.companyId,
        companyName: input.companyName,
        status: 'pending',
        expiresAt: input.expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: authClaimTokens.tokenHash,
        set: {
          tenantId: input.tenantId,
          companyId: input.companyId,
          companyName: input.companyName,
          status: 'pending',
          acceptedByEmailHash: null,
          consumedAt: null,
          revokedAt: null,
          expiresAt: input.expiresAt,
          updatedAt: now,
        },
      })
      .returning()
      .execute());

    return claimFromRow(expectRow<AuthClaimTokenRow>(rows));
  }

  async findClaimTokenByHash(tokenHash: string): Promise<ClaimTokenPersistenceRow | undefined> {
    const rows = await this.withAccountTokenScope(tokenHash, undefined, (client) => client
      .select()
      .from(authClaimTokens)
      .where(eq(authClaimTokens.tokenHash, tokenHash))
      .execute());

    return rows[0] ? claimFromRow(rows[0] as AuthClaimTokenRow) : undefined;
  }

  async acceptClaimToken(tokenHash: string, acceptedByEmailHash: string, acceptedAt: Date): Promise<ClaimTokenPersistenceRow | undefined> {
    const rows = await this.withAccountTokenScope(tokenHash, undefined, (client) => client
      .update(authClaimTokens)
      .set({
        status: 'accepted',
        acceptedByEmailHash,
        consumedAt: acceptedAt,
        updatedAt: acceptedAt,
      })
      .where(and(
        eq(authClaimTokens.tokenHash, tokenHash),
        eq(authClaimTokens.status, 'pending'),
        gt(authClaimTokens.expiresAt, acceptedAt),
      ))
      .returning()
      .execute());

    return rows[0] ? claimFromRow(rows[0] as AuthClaimTokenRow) : undefined;
  }

  async revokeClaimToken(tokenHash: string, revokedAt: Date): Promise<ClaimTokenPersistenceRow | undefined> {
    const rows = await this.withAccountTokenScope(tokenHash, undefined, (client) => client
      .update(authClaimTokens)
      .set({
        status: 'revoked',
        revokedAt,
        updatedAt: revokedAt,
      })
      .where(eq(authClaimTokens.tokenHash, tokenHash))
      .returning()
      .execute());

    return rows[0] ? claimFromRow(rows[0] as AuthClaimTokenRow) : undefined;
  }

  async createTeamInvitation(input: CreateTeamInvitationInput): Promise<TeamInvitationPersistenceRow> {
    const now = new Date();
    const rows = await this.withAccountTokenScope(input.tokenHash, { tenantId: input.tenantId, companyId: input.companyId }, async (client, transaction) => {
      // Um convite aberto por pessoa e empresa: o novo cancela o anterior, na mesma transação e em fila.
      await transaction.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`dz23:invitation:${input.companyId}:${input.userId}`}, 0))`);
      await client
        .update(authTeamInvitations)
        .set({ status: 'revoked', revokedAt: now, updatedAt: now })
        .where(and(
          eq(authTeamInvitations.tenantId, input.tenantId),
          eq(authTeamInvitations.companyId, input.companyId),
          eq(authTeamInvitations.userId, input.userId),
          eq(authTeamInvitations.status, 'pending'),
          ne(authTeamInvitations.tokenHash, input.tokenHash),
        ))
        .returning()
        .execute();
      return client
        .insert(authTeamInvitations)
        .values({
          id: randomUUID(),
          tokenHash: input.tokenHash,
          tenantId: input.tenantId,
          companyId: input.companyId,
          userId: input.userId,
          invitedEmailHash: input.invitedEmailHash,
          invitedByUserId: input.invitedByUserId,
          role: input.role,
          status: 'pending',
          expiresAt: input.expiresAt,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: authTeamInvitations.tokenHash,
          set: {
            tenantId: input.tenantId,
            companyId: input.companyId,
            userId: input.userId,
            invitedEmailHash: input.invitedEmailHash,
            invitedByUserId: input.invitedByUserId,
            role: input.role,
            status: 'pending',
            consumedAt: null,
            revokedAt: null,
            expiresAt: input.expiresAt,
            updatedAt: now,
          },
        })
        .returning()
        .execute();
    });

    return teamInvitationFromRow(expectRow<AuthTeamInvitationRow>(rows));
  }

  async findTeamInvitationByHash(tokenHash: string): Promise<TeamInvitationPersistenceRow | undefined> {
    const rows = await this.withAccountTokenScope(tokenHash, undefined, (client) => client
      .select()
      .from(authTeamInvitations)
      .where(eq(authTeamInvitations.tokenHash, tokenHash))
      .execute());

    return rows[0] ? teamInvitationFromRow(rows[0] as AuthTeamInvitationRow) : undefined;
  }

  async acceptTeamInvitation(tokenHash: string, acceptedAt: Date): Promise<TeamInvitationPersistenceRow | undefined> {
    const rows = await this.withAccountTokenScope(tokenHash, undefined, (client) => client
      .update(authTeamInvitations)
      .set({
        status: 'accepted',
        consumedAt: acceptedAt,
        updatedAt: acceptedAt,
      })
      .where(and(
        eq(authTeamInvitations.tokenHash, tokenHash),
        eq(authTeamInvitations.status, 'pending'),
        gt(authTeamInvitations.expiresAt, acceptedAt),
      ))
      .returning()
      .execute());

    return rows[0] ? teamInvitationFromRow(rows[0] as AuthTeamInvitationRow) : undefined;
  }

  async revokeTeamInvitation(tokenHash: string, revokedAt: Date): Promise<TeamInvitationPersistenceRow | undefined> {
    const rows = await this.withAccountTokenScope(tokenHash, undefined, (client) => client
      .update(authTeamInvitations)
      .set({
        status: 'revoked',
        revokedAt,
        updatedAt: revokedAt,
      })
      .where(eq(authTeamInvitations.tokenHash, tokenHash))
      .returning()
      .execute());

    return rows[0] ? teamInvitationFromRow(rows[0] as AuthTeamInvitationRow) : undefined;
  }

  private async withPasswordResetScope<T>(
    scope: { tokenHash?: string; userId?: string },
    operation: (client: DrizzleAccountFlowClient) => Promise<T>,
  ): Promise<T> {
    return this.dbClient.transaction(async (transaction: DatabaseTransaction) => {
      await transaction.execute(sql`
        SELECT
          set_config('dz23.password_reset_token_hash', ${scope.tokenHash ?? ''}, true),
          set_config('dz23.password_reset_user_id', ${scope.userId ?? ''}, true)
      `);
      return operation(transaction as unknown as DrizzleAccountFlowClient);
    });
  }

  private client(): DrizzleAccountFlowClient {
    return this.dbClient as unknown as DrizzleAccountFlowClient;
  }

  // F0-C4: convite e reivindicação são achados pelo hash do token (segredo do link), antes de
  // haver sessão; a política RLS só mostra a linha cujo hash está na transação.
  // F0-C4b item 12: pelo hash só SELECT e UPDATE (aceitar/revogar), sem trocar inquilino; criar
  // exige o escopo do inquilino/empresa na transação (política de inquilino).
  private async withAccountTokenScope<T>(
    tokenHash: string,
    scope: { tenantId: string; companyId: string } | undefined,
    operation: (client: DrizzleAccountFlowClient, transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return this.dbClient.transaction(async (transaction: DatabaseTransaction) => {
      await transaction.execute(sql`SELECT set_config('dz23.account_flow_token_hash', ${tokenHash}, true), set_config('dz23.tenant_id', ${scope?.tenantId ?? ''}, true), set_config('dz23.company_id', ${scope?.companyId ?? ''}, true)`);
      return operation(transaction as unknown as DrizzleAccountFlowClient, transaction);
    });
  }
}

function passwordResetFromRow(row: AuthPasswordResetTokenRow): PasswordResetTokenPersistenceRow {
  return {
    id: row.id,
    userId: row.userId,
    tokenHash: row.tokenHash,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    consumedAt: row.consumedAt,
    revokedAt: row.revokedAt,
  };
}

function otpFromRow(row: AuthOtpChallengeRow): OtpChallengePersistenceRow {
  return {
    id: row.id,
    emailHash: row.emailHash,
    purpose: row.purpose,
    otpHash: row.otpHash,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    consumedAt: row.consumedAt,
    revokedAt: row.revokedAt,
  };
}

function claimFromRow(row: AuthClaimTokenRow): ClaimTokenPersistenceRow {
  return {
    id: row.id,
    tokenHash: row.tokenHash,
    tenantId: row.tenantId,
    companyId: row.companyId,
    companyName: row.companyName,
    status: row.status,
    acceptedByEmailHash: row.acceptedByEmailHash,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    consumedAt: row.consumedAt,
    revokedAt: row.revokedAt,
  };
}

function teamInvitationFromRow(row: AuthTeamInvitationRow): TeamInvitationPersistenceRow {
  return {
    id: row.id,
    tokenHash: row.tokenHash,
    tenantId: row.tenantId,
    companyId: row.companyId,
    userId: row.userId,
    invitedEmailHash: row.invitedEmailHash,
    invitedByUserId: row.invitedByUserId,
    role: row.role,
    status: row.status,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    consumedAt: row.consumedAt,
    revokedAt: row.revokedAt,
  };
}

function expectRow<TRow>(rows: unknown[]): TRow {
  const row = rows[0];
  if (!row) {
    throw new Error('ACCOUNT_FLOW_WRITE_FAILED');
  }

  return row as TRow;
}
