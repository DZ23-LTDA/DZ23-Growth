import type {
  ExternalAccessGrantRecord,
  ExternalIdentityAuditEvent,
  ExternalIdentityRecord,
  ExternalIdentityScope,
  ExternalSessionRecord,
} from './external-identity.types.js';

export interface ExternalIdentityRepository {
  issueGrant(input: {
    identity: ExternalIdentityRecord;
    grant: ExternalAccessGrantRecord;
    audit: ExternalIdentityAuditEvent;
  }): Promise<void>;
  redeemGrant(input: {
    tokenHash: string;
    now: Date;
    session: ExternalSessionRecord;
    audit: Omit<ExternalIdentityAuditEvent, 'tenantId' | 'companyId' | 'identityId'>;
  }): Promise<{ identity: ExternalIdentityRecord; grant: ExternalAccessGrantRecord }>;
  findSessionByTokenHash(tokenHash: string): Promise<{ identity: ExternalIdentityRecord; session: ExternalSessionRecord } | null>;
  revokeSession(input: {
    scope: ExternalIdentityScope;
    sessionId: string;
    actorId: string;
    now: Date;
    auditId: string;
  }): Promise<boolean>;
  listIdentities(scope: ExternalIdentityScope): Promise<ExternalIdentityRecord[]>;
  listAudit(scope: ExternalIdentityScope): Promise<ExternalIdentityAuditEvent[]>;
}
