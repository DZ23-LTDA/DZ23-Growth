export type ExternalIdentityKind = 'customer' | 'employee';
export type ExternalIdentityStatus = 'active' | 'revoked';
export type ExternalGrantStatus = 'pending' | 'consumed' | 'revoked';
export type ExternalSessionStatus = 'active' | 'revoked';

export type ExternalIdentityScope = {
  tenantId: string;
  companyId: string;
};

export type ExternalIdentityRecord = ExternalIdentityScope & {
  id: string;
  kind: ExternalIdentityKind;
  subjectRef: string;
  emailHash: string;
  status: ExternalIdentityStatus;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date;
};

export type ExternalAccessGrantRecord = ExternalIdentityScope & {
  id: string;
  identityId: string;
  tokenHash: string;
  scopes: string[];
  status: ExternalGrantStatus;
  expiresAt: Date;
  createdByUserId: string;
  createdAt: Date;
  updatedAt: Date;
  consumedAt?: Date;
  revokedAt?: Date;
};

export type ExternalSessionRecord = ExternalIdentityScope & {
  id: string;
  identityId: string;
  tokenHash: string;
  scopes: string[];
  status: ExternalSessionStatus;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  revokedAt?: Date;
};

export type ExternalIdentityAuditAction = 'grant_issued' | 'grant_redeemed' | 'session_revoked';

export type ExternalIdentityAuditEvent = ExternalIdentityScope & {
  id: string;
  identityId: string;
  actorType: 'tenant_user' | 'external_identity';
  actorId: string;
  action: ExternalIdentityAuditAction;
  outcome: 'success' | 'rejected';
  occurredAt: Date;
};

export type ExternalPrincipal = ExternalIdentityScope & {
  identityId: string;
  kind: ExternalIdentityKind;
  subjectRef: string;
  scopes: string[];
  sessionId: string;
};

export class ExternalIdentityError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = 'ExternalIdentityError';
  }
}
