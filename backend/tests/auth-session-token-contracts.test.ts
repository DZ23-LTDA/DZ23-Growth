import { describe, expect, it, vi } from 'vitest';

import {
  AuthenticateUserUseCase,
  InMemoryAuthAttemptRepository,
  InMemorySessionRepository,
  JwtTokenIssuer,
  SessionPolicy,
  SessionsService,
  hashAuthAttemptValue,
  hashSessionToken,
} from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  JoseJwtAuthAdapter,
  createJwtAuthConfig,
} from '../api/src/security/index.js';
import {
  MembershipRepositoryFactory,
  MembershipService,
} from '../api/src/membership/index.js';
import {
  InMemoryUserRepository,
  UsersService,
} from '../api/src/users/index.js';
import { validEnv } from './helpers/env.js';
import { noSecondFactor } from './helpers/second-factor.js';

import type { AuthProvider } from '../api/src/auth/index.js';
import type {
  CompanyMembership,
  InMemoryMembershipRepositoryData,
  TenantMembership,
} from '../api/src/membership/index.js';
import type { User } from '../api/src/users/index.js';

const now = '2026-07-02T00:00:00.000Z';

function config(): ConfigService {
  return ConfigService.fromEnv(validEnv());
}

function user(): User {
  return {
    id: 'user-1',
    email: 'user@dz23.com.br',
    status: 'active',
    profile: { displayName: 'User One' },
    createdAt: now,
    updatedAt: now,
  };
}

function membershipData(): InMemoryMembershipRepositoryData {
  const tenantMemberships: TenantMembership[] = [{
    actorId: 'user-1',
    tenantId: 'tenant_1',
    role: 'manager',
    status: 'active',
  }];
  const companyMemberships: CompanyMembership[] = [{
    actorId: 'user-1',
    tenantId: 'tenant_1',
    companyId: 'company-1',
    role: 'manager',
    status: 'active',
  }];

  return { tenantMemberships, companyMemberships };
}

function authProvider(): AuthProvider {
  return {
    async resolveTenantId() {
      return 'tenant_1';
    },
  };
}

async function createSession(repository = new InMemorySessionRepository()) {
  return repository.createSession({
    userId: 'user-1',
    tenantId: 'tenant_1',
    companyIds: ['company-1'],
    allowedBusinessUnitIds: ['22222222-2222-4222-8222-222222222222'],
    role: 'manager',
    metadata: new SessionPolicy().sanitizeMetadata({
      ip: '203.0.113.10',
      userAgent: 'Mozilla Test Agent',
      deviceName: 'Front Desk',
    }),
    expiresAt: '2099-08-01T00:00:00.000Z',
  });
}

function loginUseCase(options: {
  sessionRepository?: InMemorySessionRepository;
  tokenIssuer?: JwtTokenIssuer;
} = {}): AuthenticateUserUseCase {
  const appConfig = config();
  const database = new DatabaseService(appConfig);
  const users = new UsersService(new InMemoryUserRepository({ users: [user()] }));
  const membership = new MembershipService(new MembershipRepositoryFactory(appConfig, database, {
    fallbackData: membershipData(),
  }));

  return new AuthenticateUserUseCase({
    secondFactor: noSecondFactor,
    users,
    membership,
    attempts: new InMemoryAuthAttemptRepository(),
    authProvider: authProvider(),
    ...(options.sessionRepository ? { sessionRepository: options.sessionRepository } : {}),
    ...(options.tokenIssuer ? { tokenIssuer: options.tokenIssuer } : {}),
  });
}

describe('Auth session and token issuer contracts', () => {
  it('builds safe claims from session context', async () => {
    const issuer = new JwtTokenIssuer(createJwtAuthConfig(config()));
    const issuedAt = new Date(now);
    const session = await createSession();
    const claims = issuer.buildClaims({
      userId: session.userId,
      tenantId: session.tenantId,
      role: session.role,
      allowedRoles: ['manager'],
      allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
      allowedBusinessUnitIds: session.allowedBusinessUnitIds,
      sessionId: session.id,
      issuedAt,
      expiresAt: new SessionPolicy().accessTokenExpiresAt(issuedAt),
    });
    const serialized = JSON.stringify(claims);
    expect(claims.allowedBusinessUnitIds).toEqual(['22222222-2222-4222-8222-222222222222']);

    expect(claims).toMatchObject({
      sub: 'user-1',
      tenantId: 'tenant_1',
      role: 'manager',
      allowedRoles: ['manager'],
      allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
      sessionId: session.id,
    });
    expect(serialized).not.toContain('203.0.113.10');
    expect(serialized).not.toContain('Mozilla Test Agent');
  });

  it('issues access token accepted by JWT Auth Adapter', async () => {
    const jwtConfig = createJwtAuthConfig(config());
    const issuer = new JwtTokenIssuer(jwtConfig);
    const session = await createSession();
    const accessToken = await issuer.issueAccessToken({
      session,
      allowedRoles: ['manager'],
      issuedAt: new Date(),
    });
    const validation = await new JoseJwtAuthAdapter(jwtConfig).validateToken(accessToken);

    expect(accessToken).toBeTypeOf('string');
    expect(validation).toMatchObject({
      valid: true,
      authClaims: {
        userId: 'user-1',
        tenantId: 'tenant_1',
        role: 'manager',
      },
    });
  });

  it('issues opaque refresh token without persisting it', async () => {
    const issuer = new JwtTokenIssuer(createJwtAuthConfig(config()));
    const repository = new InMemorySessionRepository();
    const session = await createSession(repository);
    const refreshToken = issuer.issueRefreshToken({
      session,
      allowedRoles: ['manager'],
      issuedAt: new Date(now),
    });
    const stored = await repository.getSessionById(session.id);

    expect(refreshToken).toMatch(/^dz23_rt_[A-Za-z0-9_-]+$/u);
    expect(refreshToken).not.toContain(session.id);
    expect(refreshToken).not.toContain(session.userId);
    expect(JSON.stringify(stored)).not.toContain(refreshToken);
  });

  it('rotates refresh token and detects reuse by revoking the session', async () => {
    const repository = new InMemorySessionRepository();
    const sessions = new SessionsService(repository);
    const session = await createSession(repository);
    const oldRefreshToken = 'dz23_rt_old_refresh_token';
    const newRefreshToken = 'dz23_rt_new_refresh_token';

    await repository.markRefreshRotated({
      sessionId: session.id,
      refreshTokenHash: hashSessionToken(oldRefreshToken),
      refreshTokenVersion: 2,
      rotatedAt: '2026-07-02T01:00:00.000Z',
    });

    const rotated = await sessions.rotateRefreshToken({
      sessionId: session.id,
      refreshToken: oldRefreshToken,
      newRefreshToken,
      rotatedAt: '2026-07-02T02:00:00.000Z',
    });

    expect(rotated).toMatchObject({
      success: true,
      refreshToken: newRefreshToken,
      refreshTokenVersion: 3,
    });
    await expect(repository.getRefreshTokenHash(session.id)).resolves.toBe(hashSessionToken(newRefreshToken));
    expect(JSON.stringify(await repository.getSessionById(session.id))).not.toContain(newRefreshToken);

    const reused = await sessions.rotateRefreshToken({
      sessionId: session.id,
      refreshToken: oldRefreshToken,
      newRefreshToken: 'dz23_rt_attacker_token',
    });

    expect(reused).toMatchObject({
      success: false,
      code: 'REFRESH_TOKEN_REUSED',
    });
    await expect(repository.getSessionById(session.id)).resolves.toMatchObject({
      status: 'revoked',
    });
  });

  it('reuses the handler validation instead of querying the session a second time', async () => {
    const repository = new InMemorySessionRepository();
    const sessions = new SessionsService(repository);
    const session = await createSession(repository);
    const oldRefreshToken = 'dz23_rt_validated_session';

    await repository.markRefreshRotated({
      sessionId: session.id,
      refreshTokenHash: hashSessionToken(oldRefreshToken),
      refreshTokenVersion: 2,
    });

    const validateSpy = vi.spyOn(sessions, 'validateSession');
    await expect(sessions.rotateRefreshToken({
      sessionId: session.id,
      refreshToken: oldRefreshToken,
      newRefreshToken: 'dz23_rt_validated_session_next',
      validatedSession: { ...session, refreshTokenVersion: 2 },
    })).resolves.toMatchObject({ success: true, refreshTokenVersion: 3 });
    expect(validateSpy).not.toHaveBeenCalled();
  });

  it('repeats the answer of the same request after a reload-aborted rotation, without advancing it', async () => {
    const repository = new InMemorySessionRepository();
    const sessions = new SessionsService(repository);
    const session = await createSession(repository);
    const oldRefreshToken = 'dz23_rt_reload_token';
    const firstNewToken = 'dz23_rt_reload_first';
    const rotatedAt = new Date().toISOString();
    const audit = {
      ipHash: session.metadata.ipHash,
      userAgentHash: session.metadata.userAgentHash,
    };

    await repository.markRefreshRotated({
      sessionId: session.id,
      refreshTokenHash: hashSessionToken(oldRefreshToken),
      refreshTokenVersion: 2,
      rotatedAt,
    });

    const first = await sessions.rotateRefreshToken({
      sessionId: session.id,
      refreshToken: oldRefreshToken,
      newRefreshToken: firstNewToken,
      audit,
    });
    const retry = await sessions.rotateRefreshToken({
      sessionId: session.id,
      refreshToken: oldRefreshToken,
      newRefreshToken: firstNewToken,
      audit,
    });

    expect(first).toMatchObject({ success: true, refreshToken: firstNewToken });
    expect(retry).toMatchObject({ success: true, refreshToken: firstNewToken, refreshTokenVersion: 3 });
    await expect(repository.getSessionById(session.id)).resolves.toMatchObject({ status: 'active', refreshTokenVersion: 3 });
  });

  it('ends the session when a rotated token returns in another request, even from the same device', async () => {
    const repository = new InMemorySessionRepository();
    const sessions = new SessionsService(repository);
    const session = await createSession(repository);
    const oldRefreshToken = 'dz23_rt_normalized_fingerprint';
    const firstNewToken = 'dz23_rt_normalized_first';
    const retryNewToken = 'dz23_rt_normalized_retry';
    const rotatedAt = new Date().toISOString();
    const audit = {
      ipHash: hashAuthAttemptValue('203.0.113.10'),
      userAgentHash: hashAuthAttemptValue('Mozilla Test Agent'),
    };

    await repository.markRefreshRotated({
      sessionId: session.id,
      refreshTokenHash: hashSessionToken(oldRefreshToken),
      refreshTokenVersion: 2,
      rotatedAt,
    });

    const first = await sessions.rotateRefreshToken({
      sessionId: session.id,
      refreshToken: oldRefreshToken,
      newRefreshToken: firstNewToken,
      audit,
    });
    const retry = await sessions.rotateRefreshToken({
      sessionId: session.id,
      refreshToken: oldRefreshToken,
      newRefreshToken: retryNewToken,
      audit,
    });

    expect(first).toMatchObject({ success: true, refreshToken: firstNewToken });
    expect(retry).toMatchObject({ success: false, code: 'REFRESH_TOKEN_REUSED' });
    await expect(repository.getSessionById(session.id)).resolves.toMatchObject({ status: 'revoked' });
  });

  it('allows only one winner when the same refresh token is rotated concurrently', async () => {
    const repository = new InMemorySessionRepository();
    const sessions = new SessionsService(repository);
    const session = await createSession(repository);
    const refreshToken = 'dz23_rt_single_use_token';

    await repository.markRefreshRotated({
      sessionId: session.id,
      refreshTokenHash: hashSessionToken(refreshToken),
      refreshTokenVersion: 2,
    });

    const results = await Promise.all([
      sessions.rotateRefreshToken({
        sessionId: session.id,
        refreshToken,
        newRefreshToken: 'dz23_rt_winner_a',
      }),
      sessions.rotateRefreshToken({
        sessionId: session.id,
        refreshToken,
        newRefreshToken: 'dz23_rt_winner_b',
      }),
    ]);

    expect(results.filter((result) => result.success)).toHaveLength(1);
    expect(results.filter((result) => !result.success)).toEqual([
      expect.objectContaining({ code: 'REFRESH_TOKEN_REUSED' }),
    ]);
    await expect(repository.getSessionById(session.id)).resolves.toMatchObject({ status: 'revoked' });
  });

  it('blocks expired and revoked sessions during validation', async () => {
    const repository = new InMemorySessionRepository();
    const sessions = new SessionsService(repository);
    const expired = await repository.createSession({
      userId: 'user-1',
      tenantId: 'tenant_1',
      companyIds: ['company-1'],
      role: 'manager',
      expiresAt: '2026-07-01T00:00:00.000Z',
    });
    const active = await createSession(repository);

    await expect(sessions.validateSession(expired.id, new Date(now))).resolves.toMatchObject({
      valid: false,
      code: 'SESSION_EXPIRED',
    });
    await repository.revokeSession({ sessionId: active.id });
    await expect(sessions.validateSession(active.id, new Date(now))).resolves.toMatchObject({
      valid: false,
      code: 'SESSION_REVOKED',
    });
  });

  it('creates, revokes, rotates and lists active sessions', async () => {
    const repository = new InMemorySessionRepository();
    const session = await createSession(repository);

    await expect(repository.getSessionById(session.id)).resolves.toMatchObject({
      id: session.id,
      status: 'active',
    });
    await expect(repository.listActiveSessionsByUser('user-1')).resolves.toHaveLength(1);
    await expect(repository.markRefreshRotated({
      sessionId: session.id,
      rotatedAt: '2026-07-02T01:00:00.000Z',
    })).resolves.toMatchObject({
      refreshRotatedAt: '2026-07-02T01:00:00.000Z',
    });
    await expect(repository.revokeSession({
      sessionId: session.id,
      revokedAt: '2026-07-02T02:00:00.000Z',
    })).resolves.toMatchObject({
      status: 'revoked',
      revokedAt: '2026-07-02T02:00:00.000Z',
    });
    await expect(repository.listActiveSessionsByUser('user-1')).resolves.toEqual([]);
  });

  it('AuthenticateUserUseCase returns token pair when issuer is provided', async () => {
    const sessionRepository = new InMemorySessionRepository();
    const result = await loginUseCase({
      sessionRepository,
      tokenIssuer: new JwtTokenIssuer(createJwtAuthConfig(config())),
    }).execute({
      email: 'user@dz23.com.br',
      password: 'placeholder-password',
    });
    const serialized = JSON.stringify(result);

    expect(result).toMatchObject({
      success: true,
      session: {
        issued: true,
        tokenType: 'Bearer',
        expiresIn: 900,
      },
    });
    if (result.success && result.session.issued) {
      expect(result.session.accessToken).toBeTypeOf('string');
      expect(result.session.refreshToken).toMatch(/^dz23_rt_[A-Za-z0-9_-]+$/u);
    }
    await expect(sessionRepository.listActiveSessionsByUser('user-1')).resolves.toHaveLength(1);
    expect(serialized).not.toContain('placeholder-password');
  });

  it('AuthenticateUserUseCase keeps legacy structural result without issuer', async () => {
    const result = await loginUseCase().execute({
      email: 'user@dz23.com.br',
      password: 'placeholder-password',
    });

    expect(result).toMatchObject({
      success: true,
      session: {
        issued: false,
        reason: 'TOKENS_NOT_IMPLEMENTED',
      },
    });
  });

  it('token issuer errors do not leak tokens', async () => {
    const issuer = new JwtTokenIssuer({
      issuer: 'issuer',
      audience: 'audience',
      allowedAlgorithms: ['unsupported'],
      clockToleranceSeconds: 0,
      secret: 'secret',
    });
    const session = await createSession();
    const result = await issuer.issueTokenPair({
      session,
      allowedRoles: ['manager'],
      issuedAt: new Date(now),
    });
    const serialized = JSON.stringify(result);

    expect(result).toMatchObject({
      success: false,
      code: 'TOKEN_ISSUE_FAILED',
    });
    expect(serialized).not.toContain('accessToken');
    expect(serialized).not.toContain('refreshToken');
    expect(serialized).not.toContain('secret');
  });
});
