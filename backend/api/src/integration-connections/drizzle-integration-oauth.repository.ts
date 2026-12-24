import { and, eq, gt, isNull, sql } from 'drizzle-orm';

import { writingOnlyTo } from '../database/read-only.js';
import { EXTERNAL_READ_TABLES } from '../function-catalog/audited-reads.js';

import type { DatabaseService } from '../database/index.js';
import {
  integrationOAuthAuditEvents,
  integrationOAuthGrants,
  integrationOAuthStates,
} from './integration-oauth.schema.js';
import type {
  IntegrationOAuthGrantRepository,
  IntegrationOAuthStateRepository,
} from './integration-oauth.repository.js';
import type {
  IntegrationOAuthActorScope,
  IntegrationOAuthAuditEvent,
  IntegrationOAuthAuditRecorder,
  IntegrationOAuthGrantRecord,
  IntegrationOAuthProviderId,
  IntegrationOAuthStateRecord,
} from './integration-oauth.types.js';
import type { IntegrationScope } from './integration-connection.types.js';

export class DrizzleIntegrationOAuthStateRepository implements IntegrationOAuthStateRepository {
  constructor(private readonly database: DatabaseService) {}

  async create(record: IntegrationOAuthStateRecord): Promise<void> {
    await this.database.withTenantScope(record, async (transaction) =>
      transaction.insert(integrationOAuthStates).values({
        id: record.id,
        tenantId: record.tenantId,
        companyId: record.companyId,
        actorId: record.actorId,
        providerId: record.providerId,
        stateHash: record.stateHash,
        codeVerifierEnvelope: record.codeVerifierEnvelope,
        redirectUri: record.redirectUri,
        scopes: record.scopes,
        expiresAt: record.expiresAt,
        consumedAt: record.consumedAt ?? null,
        createdAt: record.createdAt,
      }),
    );
  }

  async consume(
    scope: IntegrationOAuthActorScope,
    providerId: IntegrationOAuthProviderId,
    stateHash: string,
    consumedAt: Date,
  ): Promise<IntegrationOAuthStateRecord | null> {
    const rows = await this.database.withTenantScope(scope, async (transaction) =>
      transaction
        .update(integrationOAuthStates)
        .set({ consumedAt })
        .where(
          and(
            eq(integrationOAuthStates.tenantId, scope.tenantId),
            eq(integrationOAuthStates.companyId, scope.companyId),
            eq(integrationOAuthStates.actorId, scope.actorId),
            eq(integrationOAuthStates.providerId, providerId),
            eq(integrationOAuthStates.stateHash, stateHash),
            isNull(integrationOAuthStates.consumedAt),
            gt(integrationOAuthStates.expiresAt, consumedAt),
          ),
        )
        .returning(),
    );
    return rows[0] ? stateFromRow(rows[0]) : null;
  }

  // Limpeza de todas as empresas: só pela função SECURITY DEFINER estreita (F0-C4), que apaga
  // estados vencidos e nada mais; o papel da aplicação não vê estados de outras empresas.
  async deleteExpired(before: Date): Promise<number> {
    const result = await this.database.getClient().execute(sql`
      SELECT dz23_api.purge_expired_integration_oauth_states(${before.toISOString()}::timestamptz) AS removed
    `);
    return Number((result.rows[0] as { removed?: unknown } | undefined)?.removed ?? 0);
  }
}

export class DrizzleIntegrationOAuthGrantRepository implements IntegrationOAuthGrantRepository {
  constructor(private readonly database: DatabaseService) {}

  async find(
    scope: IntegrationScope,
    providerId: IntegrationOAuthProviderId,
  ): Promise<IntegrationOAuthGrantRecord | null> {
    const rows = await this.database.withTenantScope(scope, async (transaction) =>
      transaction
        .select()
        .from(integrationOAuthGrants)
        .where(
          and(
            eq(integrationOAuthGrants.tenantId, scope.tenantId),
            eq(integrationOAuthGrants.companyId, scope.companyId),
            eq(integrationOAuthGrants.providerId, providerId),
          ),
        ),
    );
    return rows[0] ? grantFromRow(rows[0]) : null;
  }

  async upsert(record: IntegrationOAuthGrantRecord): Promise<IntegrationOAuthGrantRecord> {
    const values = grantToRow(record);
    const rows = await this.database.withTenantScope(record, async (transaction) =>
      transaction
        .insert(integrationOAuthGrants)
        .values(values)
        .onConflictDoUpdate({
          target: [
            integrationOAuthGrants.tenantId,
            integrationOAuthGrants.companyId,
            integrationOAuthGrants.providerId,
          ],
          set: {
            tokenEnvelope: values.tokenEnvelope,
            scopes: values.scopes,
            tokenType: values.tokenType,
            externalAccountId: values.externalAccountId,
            externalAccountLabel: values.externalAccountLabel,
            status: values.status,
            expiresAt: values.expiresAt,
            refreshExpiresAt: values.refreshExpiresAt,
            lastErrorCode: values.lastErrorCode,
            version: record.version,
            updatedAt: values.updatedAt,
            revokedAt: values.revokedAt,
          },
        })
        .returning(),
    );
    if (!rows[0]) throw new Error('INTEGRATION_OAUTH_GRANT_WRITE_FAILED');
    return grantFromRow(rows[0]);
  }

  async refresh(record: IntegrationOAuthGrantRecord, expectedVersion: number): Promise<IntegrationOAuthGrantRecord | null> {
    const { tokenEnvelope, scopes, tokenType, externalAccountId, externalAccountLabel, expiresAt, refreshExpiresAt, version, updatedAt } = grantToRow(record);
    // Acesso renovado no meio de uma consulta despachada também é guardado: ver `EXTERNAL_READ_TABLES`.
    const rows = await writingOnlyTo(EXTERNAL_READ_TABLES, () => this.database.withTenantScope(record, async (transaction) =>
      transaction
        .update(integrationOAuthGrants)
        .set({ tokenEnvelope, scopes, tokenType, externalAccountId, externalAccountLabel, expiresAt, refreshExpiresAt, lastErrorCode: null, version, updatedAt })
        .where(
          and(
            eq(integrationOAuthGrants.tenantId, record.tenantId),
            eq(integrationOAuthGrants.companyId, record.companyId),
            eq(integrationOAuthGrants.providerId, record.providerId),
            eq(integrationOAuthGrants.id, record.id),
            eq(integrationOAuthGrants.status, 'active'),
            eq(integrationOAuthGrants.version, expectedVersion),
          ),
        )
        .returning(),
    ));
    return rows[0] ? grantFromRow(rows[0]) : null;
  }

  async revoke(
    scope: IntegrationScope,
    providerId: IntegrationOAuthProviderId,
    revokedAt: Date,
  ): Promise<IntegrationOAuthGrantRecord | null> {
    const rows = await this.database.withTenantScope(scope, async (transaction) =>
      transaction
        .update(integrationOAuthGrants)
        .set({
          status: 'revoked',
          revokedAt,
          updatedAt: revokedAt,
        })
        .where(
          and(
            eq(integrationOAuthGrants.tenantId, scope.tenantId),
            eq(integrationOAuthGrants.companyId, scope.companyId),
            eq(integrationOAuthGrants.providerId, providerId),
          ),
        )
        .returning(),
    );
    return rows[0] ? grantFromRow(rows[0]) : null;
  }
}

export class DrizzleIntegrationOAuthAuditRecorder implements IntegrationOAuthAuditRecorder {
  constructor(private readonly database: DatabaseService) {}

  /** Vale mesmo quando uma consulta despachada chama o Google: ver `EXTERNAL_READ_TABLES`. */
  async record(event: IntegrationOAuthAuditEvent): Promise<void> {
    await writingOnlyTo(EXTERNAL_READ_TABLES, () => this.database.withTenantScope(event, async (transaction) =>
      transaction.insert(integrationOAuthAuditEvents).values({
        tenantId: event.tenantId,
        companyId: event.companyId,
        actorId: event.actorId,
        providerId: event.providerId,
        operation: event.operation,
        outcome: event.outcome,
        grantId: event.grantId ?? null,
        errorCode: event.errorCode ?? null,
        occurredAt: event.occurredAt,
      }),
    ));
  }
}

function stateFromRow(
  row: typeof integrationOAuthStates.$inferSelect,
): IntegrationOAuthStateRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    actorId: row.actorId,
    providerId: row.providerId,
    stateHash: row.stateHash,
    codeVerifierEnvelope: row.codeVerifierEnvelope,
    redirectUri: row.redirectUri,
    scopes: row.scopes,
    expiresAt: row.expiresAt,
    ...(row.consumedAt ? { consumedAt: row.consumedAt } : {}),
    createdAt: row.createdAt,
  };
}

function grantToRow(
  record: IntegrationOAuthGrantRecord,
): typeof integrationOAuthGrants.$inferInsert {
  return {
    id: record.id,
    tenantId: record.tenantId,
    companyId: record.companyId,
    providerId: record.providerId,
    tokenEnvelope: record.tokenEnvelope,
    scopes: record.scopes,
    tokenType: record.tokenType,
    externalAccountId: record.externalAccountId ?? null,
    externalAccountLabel: record.externalAccountLabel ?? null,
    status: record.status,
    expiresAt: record.expiresAt ?? null,
    refreshExpiresAt: record.refreshExpiresAt ?? null,
    lastErrorCode: record.lastErrorCode ?? null,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revokedAt: record.revokedAt ?? null,
  };
}

function grantFromRow(
  row: typeof integrationOAuthGrants.$inferSelect,
): IntegrationOAuthGrantRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    providerId: row.providerId,
    tokenEnvelope: row.tokenEnvelope,
    scopes: row.scopes,
    tokenType: row.tokenType,
    ...(row.externalAccountId ? { externalAccountId: row.externalAccountId } : {}),
    ...(row.externalAccountLabel ? { externalAccountLabel: row.externalAccountLabel } : {}),
    status: row.status as IntegrationOAuthGrantRecord['status'],
    ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
    ...(row.refreshExpiresAt ? { refreshExpiresAt: row.refreshExpiresAt } : {}),
    ...(row.lastErrorCode ? { lastErrorCode: row.lastErrorCode } : {}),
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.revokedAt ? { revokedAt: row.revokedAt } : {}),
  };
}
