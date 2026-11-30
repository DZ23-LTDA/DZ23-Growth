import { ExternalIdentityError } from './external-identity.types.js';

import type { ExternalIdentityRepository } from './external-identity.repository.js';
import type {
  ExternalAccessGrantRecord,
  ExternalIdentityAuditEvent,
  ExternalIdentityRecord,
  ExternalSessionRecord,
} from './external-identity.types.js';

export class InMemoryExternalIdentityRepository implements ExternalIdentityRepository {
  readonly identities: ExternalIdentityRecord[] = [];
  readonly grants: ExternalAccessGrantRecord[] = [];
  readonly sessions: ExternalSessionRecord[] = [];
  readonly audit: ExternalIdentityAuditEvent[] = [];

  async issueGrant(input: { identity: ExternalIdentityRecord; grant: ExternalAccessGrantRecord; audit: ExternalIdentityAuditEvent }): Promise<void> {
    const existing = this.identities.find((identity) => identity.tenantId === input.identity.tenantId
      && identity.companyId === input.identity.companyId
      && identity.kind === input.identity.kind
      && identity.subjectRef === input.identity.subjectRef
      && !identity.deletedAt);
    const identity = existing ?? input.identity;
    if (!existing) this.identities.push(identity);
    this.grants.push({ ...input.grant, identityId: identity.id });
    this.audit.push({ ...input.audit, identityId: identity.id });
  }

  async redeemGrant(input: Parameters<ExternalIdentityRepository['redeemGrant']>[0]) {
    const grant = this.grants.find((candidate) => candidate.tokenHash === input.tokenHash);
    if (!grant || grant.status !== 'pending') throw new ExternalIdentityError('EXTERNAL_GRANT_INVALID', 'External grant is invalid.', 401);
    if (grant.expiresAt.getTime() <= input.now.getTime()) throw new ExternalIdentityError('EXTERNAL_GRANT_EXPIRED', 'External grant expired.', 401);
    const identity = this.identities.find((candidate) => candidate.id === grant.identityId
      && candidate.tenantId === grant.tenantId && candidate.companyId === grant.companyId && !candidate.deletedAt);
    if (!identity || identity.status !== 'active') throw new ExternalIdentityError('EXTERNAL_IDENTITY_INACTIVE', 'External identity is inactive.', 403);
    grant.status = 'consumed';
    grant.consumedAt = input.now;
    grant.updatedAt = input.now;
    this.sessions.push({
      ...input.session,
      tenantId: grant.tenantId,
      companyId: grant.companyId,
      identityId: identity.id,
      scopes: [...grant.scopes],
    });
    this.audit.push({ ...input.audit, tenantId: grant.tenantId, companyId: grant.companyId, identityId: identity.id, actorId: identity.id });
    return { identity: { ...identity }, grant: { ...grant, scopes: [...grant.scopes] } };
  }

  async findSessionByTokenHash(tokenHash: string) {
    const session = this.sessions.find((candidate) => candidate.tokenHash === tokenHash);
    if (!session) return null;
    const identity = this.identities.find((candidate) => candidate.id === session.identityId
      && candidate.tenantId === session.tenantId && candidate.companyId === session.companyId);
    return identity ? { identity: { ...identity }, session: { ...session, scopes: [...session.scopes] } } : null;
  }

  async revokeSession(input: Parameters<ExternalIdentityRepository['revokeSession']>[0]): Promise<boolean> {
    const session = this.sessions.find((candidate) => candidate.id === input.sessionId
      && candidate.tenantId === input.scope.tenantId && candidate.companyId === input.scope.companyId);
    if (!session || session.status === 'revoked') return false;
    session.status = 'revoked';
    session.revokedAt = input.now;
    session.updatedAt = input.now;
    this.audit.push({
      ...input.scope,
      id: input.auditId,
      identityId: session.identityId,
      actorType: 'tenant_user',
      actorId: input.actorId,
      action: 'session_revoked',
      outcome: 'success',
      occurredAt: input.now,
    });
    return true;
  }

  async listIdentities(scope: { tenantId: string; companyId: string }) {
    return this.identities.filter((identity) => identity.tenantId === scope.tenantId
      && identity.companyId === scope.companyId && !identity.deletedAt).map((identity) => ({ ...identity }));
  }

  async listAudit(scope: { tenantId: string; companyId: string }) {
    return this.audit.filter((event) => event.tenantId === scope.tenantId && event.companyId === scope.companyId).map((event) => ({ ...event }));
  }
}
