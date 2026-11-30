import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';

import { ExternalIdentityError } from './external-identity.types.js';

import type { ExternalIdentityRepository } from './external-identity.repository.js';
import type { ExternalIdentityKind, ExternalIdentityScope, ExternalPrincipal } from './external-identity.types.js';

const scopePattern = /^[a-z][a-z0-9_.:-]{2,95}$/u;

export class ExternalIdentityService {
  constructor(
    private readonly repository: ExternalIdentityRepository,
    private readonly options: {
      emailHashPepper: string;
      grantTtlMs?: number;
      sessionTtlMs?: number;
      now?: () => Date;
    },
  ) {
    if (options.emailHashPepper.length < 32) throw new Error('EXTERNAL_IDENTITY_HASH_PEPPER_TOO_SHORT');
  }

  async issueGrant(input: {
    scope: ExternalIdentityScope;
    actorUserId: string;
    kind: ExternalIdentityKind;
    subjectRef: string;
    email: string;
    scopes: string[];
  }): Promise<{ identityId: string; grantId: string; grantToken: string; expiresAt: Date }> {
    validateScope(input.scope);
    const subjectRef = requiredText(input.subjectRef, 'subjectRef', 160);
    const email = normalizeEmail(input.email);
    const scopes = normalizeScopes(input.scopes);
    const actorUserId = requiredText(input.actorUserId, 'actorUserId', 160);
    const now = this.now();
    const identityId = randomUUID();
    const grantId = randomUUID();
    const grantToken = randomBytes(32).toString('base64url');
    const expiresAt = new Date(now.getTime() + (this.options.grantTtlMs ?? 24 * 60 * 60 * 1000));

    await this.repository.issueGrant({
      identity: {
        ...input.scope,
        id: identityId,
        kind: input.kind,
        subjectRef,
        emailHash: createHmac('sha256', this.options.emailHashPepper).update(email).digest('hex'),
        status: 'active',
        createdAt: now,
        updatedAt: now,
      },
      grant: {
        ...input.scope,
        id: grantId,
        identityId,
        tokenHash: hashToken(grantToken),
        scopes,
        status: 'pending',
        expiresAt,
        createdByUserId: actorUserId,
        createdAt: now,
        updatedAt: now,
      },
      audit: {
        ...input.scope,
        id: randomUUID(),
        identityId,
        actorType: 'tenant_user',
        actorId: actorUserId,
        action: 'grant_issued',
        outcome: 'success',
        occurredAt: now,
      },
    });

    return { identityId, grantId, grantToken, expiresAt };
  }

  async redeemGrant(grantToken: string): Promise<{ sessionToken: string; expiresAt: Date; principal: ExternalPrincipal }> {
    const normalizedToken = requiredText(grantToken, 'grantToken', 256);
    const now = this.now();
    const sessionToken = randomBytes(32).toString('base64url');
    const sessionId = randomUUID();
    const expiresAt = new Date(now.getTime() + (this.options.sessionTtlMs ?? 8 * 60 * 60 * 1000));
    const auditId = randomUUID();
    const result = await this.repository.redeemGrant({
      tokenHash: hashToken(normalizedToken),
      now,
      session: {
        id: sessionId,
        tenantId: '',
        companyId: '',
        identityId: '',
        tokenHash: hashToken(sessionToken),
        scopes: [],
        status: 'active',
        expiresAt,
        createdAt: now,
        updatedAt: now,
      },
      audit: {
        id: auditId,
        actorType: 'external_identity',
        actorId: 'self',
        action: 'grant_redeemed',
        outcome: 'success',
        occurredAt: now,
      },
    });

    return {
      sessionToken,
      expiresAt,
      principal: {
        tenantId: result.identity.tenantId,
        companyId: result.identity.companyId,
        identityId: result.identity.id,
        kind: result.identity.kind,
        subjectRef: result.identity.subjectRef,
        scopes: [...result.grant.scopes],
        sessionId,
      },
    };
  }

  async authenticate(sessionToken: string): Promise<ExternalPrincipal> {
    const result = await this.repository.findSessionByTokenHash(hashToken(requiredText(sessionToken, 'sessionToken', 256)));
    const now = this.now();
    if (!result || result.session.status !== 'active' || result.identity.status !== 'active') {
      throw new ExternalIdentityError('EXTERNAL_SESSION_INVALID', 'External session is invalid.', 401);
    }
    if (result.session.expiresAt.getTime() <= now.getTime()) {
      throw new ExternalIdentityError('EXTERNAL_SESSION_EXPIRED', 'External session expired.', 401);
    }
    return {
      tenantId: result.identity.tenantId,
      companyId: result.identity.companyId,
      identityId: result.identity.id,
      kind: result.identity.kind,
      subjectRef: result.identity.subjectRef,
      scopes: [...result.session.scopes],
      sessionId: result.session.id,
    };
  }

  listIdentities(scope: ExternalIdentityScope) {
    validateScope(scope);
    return this.repository.listIdentities(scope);
  }

  revokeSession(scope: ExternalIdentityScope, sessionId: string, actorUserId: string) {
    validateScope(scope);
    return this.repository.revokeSession({
      scope,
      sessionId: requiredText(sessionId, 'sessionId', 160),
      actorId: requiredText(actorUserId, 'actorUserId', 160),
      now: this.now(),
      auditId: randomUUID(),
    });
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function normalizeEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
    throw new ExternalIdentityError('EXTERNAL_EMAIL_INVALID', 'External identity email is invalid.', 400);
  }
  return email;
}

function normalizeScopes(values: string[]): string[] {
  const scopes = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  if (scopes.length === 0 || scopes.length > 32 || scopes.some((scope) => !scopePattern.test(scope))) {
    throw new ExternalIdentityError('EXTERNAL_SCOPES_INVALID', 'External identity scopes are invalid.', 400);
  }
  return scopes.sort();
}

function validateScope(scope: ExternalIdentityScope): void {
  requiredText(scope.tenantId, 'tenantId', 160);
  requiredText(scope.companyId, 'companyId', 160);
}

function requiredText(value: string, field: string, max: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > max) {
    throw new ExternalIdentityError('EXTERNAL_INPUT_INVALID', `${field} is invalid.`, 400);
  }
  return normalized;
}
