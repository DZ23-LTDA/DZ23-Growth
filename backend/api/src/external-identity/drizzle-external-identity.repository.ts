import { and, eq, isNull, sql } from 'drizzle-orm';

import {
  externalAccessGrants,
  externalIdentities,
  externalIdentityAuditEvents,
  externalSessions,
} from './external-identity.schema.js';
import { ExternalIdentityError } from './external-identity.types.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { ExternalIdentityRepository } from './external-identity.repository.js';
import type {
  ExternalAccessGrantRecord,
  ExternalIdentityAuditEvent,
  ExternalIdentityRecord,
  ExternalSessionRecord,
} from './external-identity.types.js';

export class DrizzleExternalIdentityRepository implements ExternalIdentityRepository {
  constructor(private readonly database: DatabaseService) {}

  async issueGrant(input: Parameters<ExternalIdentityRepository['issueGrant']>[0]): Promise<void> {
    await this.database.withTenantScope(input.identity, async (tx) => {
      const identityRows = await tx.insert(externalIdentities).values(toIdentityInsert(input.identity)).onConflictDoUpdate({
        target: [externalIdentities.tenantId, externalIdentities.companyId, externalIdentities.kind, externalIdentities.subjectRef],
        set: { emailHash: input.identity.emailHash, status: 'active', updatedAt: input.identity.updatedAt, deletedAt: null },
      }).returning();
      const identity = identityRows[0];
      if (!identity) throw new Error('EXTERNAL_IDENTITY_WRITE_FAILED');
      await tx.insert(externalAccessGrants).values(toGrantInsert({ ...input.grant, identityId: identity.id }));
      await tx.insert(externalIdentityAuditEvents).values(toAuditInsert({ ...input.audit, identityId: identity.id }));
    });
  }

  async redeemGrant(input: Parameters<ExternalIdentityRepository['redeemGrant']>[0]) {
    // O convite é achado pelo hash do token (política por chave); o resto da transação usa o
    // escopo do próprio convite.
    return this.database.withRlsContext({ keys: { 'dz23.external_grant_token_hash': input.tokenHash } }, async (tx) => {
      const grants = await tx.select().from(externalAccessGrants).where(eq(externalAccessGrants.tokenHash, input.tokenHash)).for('update');
      const grant = grants[0];
      if (!grant || grant.status !== 'pending') throw new ExternalIdentityError('EXTERNAL_GRANT_INVALID', 'External grant is invalid.', 401);
      await setTenantScope(tx, grant);
      if (grant.expiresAt.getTime() <= input.now.getTime()) throw new ExternalIdentityError('EXTERNAL_GRANT_EXPIRED', 'External grant expired.', 401);
      const identities = await tx.select().from(externalIdentities).where(and(
        eq(externalIdentities.id, grant.identityId),
        eq(externalIdentities.tenantId, grant.tenantId),
        eq(externalIdentities.companyId, grant.companyId),
        isNull(externalIdentities.deletedAt),
      ));
      const identity = identities[0];
      if (!identity || identity.status !== 'active') throw new ExternalIdentityError('EXTERNAL_IDENTITY_INACTIVE', 'External identity is inactive.', 403);
      const updated = await tx.update(externalAccessGrants).set({ status: 'consumed', consumedAt: input.now, updatedAt: input.now }).where(and(
        eq(externalAccessGrants.id, grant.id),
        eq(externalAccessGrants.tenantId, grant.tenantId),
        eq(externalAccessGrants.companyId, grant.companyId),
        eq(externalAccessGrants.identityId, grant.identityId),
        eq(externalAccessGrants.status, 'pending'),
      )).returning();
      if (updated.length !== 1) throw new ExternalIdentityError('EXTERNAL_GRANT_INVALID', 'External grant is invalid.', 401);
      const session = {
        ...input.session,
        tenantId: grant.tenantId,
        companyId: grant.companyId,
        identityId: identity.id,
        scopes: grant.scopes,
      };
      await tx.insert(externalSessions).values(toSessionInsert(session));
      await tx.insert(externalIdentityAuditEvents).values(toAuditInsert({
        ...input.audit,
        tenantId: grant.tenantId,
        companyId: grant.companyId,
        identityId: identity.id,
        actorId: identity.id,
      }));
      return { identity: fromIdentityRow(identity), grant: fromGrantRow(updated[0]!) };
    });
  }

  async findSessionByTokenHash(tokenHash: string) {
    return this.database.withRlsContext({ keys: { 'dz23.external_session_token_hash': tokenHash } }, async (tx) => {
      const sessions = await tx.select().from(externalSessions).where(eq(externalSessions.tokenHash, tokenHash));
      const session = sessions[0];
      if (!session) return null;
      await setTenantScope(tx, session);
      const identities = await tx.select().from(externalIdentities).where(and(
        eq(externalIdentities.id, session.identityId),
        eq(externalIdentities.tenantId, session.tenantId),
        eq(externalIdentities.companyId, session.companyId),
        isNull(externalIdentities.deletedAt),
      ));
      return identities[0] ? { identity: fromIdentityRow(identities[0]), session: fromSessionRow(session) } : null;
    });
  }

  async revokeSession(input: Parameters<ExternalIdentityRepository['revokeSession']>[0]): Promise<boolean> {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const rows = await tx.update(externalSessions).set({ status: 'revoked', revokedAt: input.now, updatedAt: input.now }).where(and(
        eq(externalSessions.id, input.sessionId),
        eq(externalSessions.tenantId, input.scope.tenantId),
        eq(externalSessions.companyId, input.scope.companyId),
        eq(externalSessions.status, 'active'),
      )).returning();
      const session = rows[0];
      if (!session) return false;
      await tx.insert(externalIdentityAuditEvents).values(toAuditInsert({
        ...input.scope,
        id: input.auditId,
        identityId: session.identityId,
        actorType: 'tenant_user',
        actorId: input.actorId,
        action: 'session_revoked',
        outcome: 'success',
        occurredAt: input.now,
      }));
      return true;
    });
  }

  async listIdentities(scope: { tenantId: string; companyId: string }) {
    const rows = await this.database.withTenantScope(scope, (tx) => tx.select().from(externalIdentities).where(and(
      eq(externalIdentities.tenantId, scope.tenantId),
      eq(externalIdentities.companyId, scope.companyId),
      isNull(externalIdentities.deletedAt),
    )));
    return rows.map(fromIdentityRow);
  }

  async listAudit(scope: { tenantId: string; companyId: string }) {
    const rows = await this.database.withTenantScope(scope, (tx) => tx.select().from(externalIdentityAuditEvents).where(and(
      eq(externalIdentityAuditEvents.tenantId, scope.tenantId),
      eq(externalIdentityAuditEvents.companyId, scope.companyId),
    )));
    return rows.map((row) => ({ ...row } as ExternalIdentityAuditEvent));
  }
}

async function setTenantScope(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }): Promise<void> {
  await tx.execute(sql`SELECT set_config('dz23.tenant_id', ${scope.tenantId}, true), set_config('dz23.company_id', ${scope.companyId}, true)`);
}

const toIdentityInsert = (record: ExternalIdentityRecord) => ({ ...record, deletedAt: record.deletedAt ?? null });
const toGrantInsert = (record: ExternalAccessGrantRecord) => ({ ...record, consumedAt: record.consumedAt ?? null, revokedAt: record.revokedAt ?? null });
const toSessionInsert = (record: ExternalSessionRecord) => ({ ...record, revokedAt: record.revokedAt ?? null });
const toAuditInsert = (record: ExternalIdentityAuditEvent) => record;

function fromIdentityRow(row: typeof externalIdentities.$inferSelect): ExternalIdentityRecord {
  const { deletedAt, ...required } = row;
  return { ...required, kind: row.kind as ExternalIdentityRecord['kind'], status: row.status as ExternalIdentityRecord['status'], ...(deletedAt ? { deletedAt } : {}) };
}
function fromGrantRow(row: typeof externalAccessGrants.$inferSelect): ExternalAccessGrantRecord {
  const { consumedAt, revokedAt, ...required } = row;
  return { ...required, scopes: row.scopes, status: row.status as ExternalAccessGrantRecord['status'], ...(consumedAt ? { consumedAt } : {}), ...(revokedAt ? { revokedAt } : {}) };
}
function fromSessionRow(row: typeof externalSessions.$inferSelect): ExternalSessionRecord {
  const { revokedAt, ...required } = row;
  return { ...required, scopes: row.scopes, status: row.status as ExternalSessionRecord['status'], ...(revokedAt ? { revokedAt } : {}) };
}
