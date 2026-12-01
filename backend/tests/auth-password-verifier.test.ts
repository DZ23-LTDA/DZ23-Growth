import { describe, expect, it } from 'vitest';

import {
  Argon2PasswordVerifier,
  AuthenticateUserUseCase,
  DefaultPasswordHashPolicy,
  InMemoryAuthAttemptRepository,
} from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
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

import type { AuthProvider, PasswordHash } from '../api/src/auth/index.js';
import type {
  CompanyMembership,
  InMemoryMembershipRepositoryData,
  TenantMembership,
} from '../api/src/membership/index.js';
import type { User } from '../api/src/users/index.js';

const now = '2026-07-02T00:00:00.000Z';
const strongPassword = 'Correct-Horse-2026!';

function testVerifier(): Argon2PasswordVerifier {
  return new Argon2PasswordVerifier({
    memoryCost: 4096,
    timeCost: 1,
    parallelism: 1,
  });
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

function useCase(verifier: Argon2PasswordVerifier) {
  const config = ConfigService.fromEnv(validEnv());
  const database = new DatabaseService(config);
  const users = new UsersService(new InMemoryUserRepository({ users: [user()] }));
  const membership = new MembershipService(new MembershipRepositoryFactory(config, database, {
    fallbackData: membershipData(),
  }));

  return new AuthenticateUserUseCase({
    secondFactor: noSecondFactor,
    users,
    membership,
    attempts: new InMemoryAuthAttemptRepository(),
    authProvider: authProvider(),
    passwordVerifier: verifier,
  });
}

describe('Auth password verifier contract', () => {
  it('verifies correct password', async () => {
    const verifier = testVerifier();
    const hash = await verifier.hashPassword(strongPassword);

    await expect(verifier.verifyPassword({ password: strongPassword, passwordHash: hash })).resolves.toMatchObject({
      valid: true,
      needsRehash: false,
    });
  });

  it('rejects incorrect password', async () => {
    const verifier = testVerifier();
    const hash = await verifier.hashPassword(strongPassword);

    await expect(verifier.verifyPassword({ password: 'Wrong-Horse-2026!', passwordHash: hash })).resolves.toMatchObject({
      valid: false,
      code: 'PASSWORD_INVALID',
    });
  });

  it('normalizes invalid hash errors', async () => {
    const verifier = testVerifier();

    await expect(verifier.verifyPassword({
      password: strongPassword,
      passwordHash: 'invalid-hash' as PasswordHash,
    })).resolves.toMatchObject({
      valid: false,
      code: 'PASSWORD_HASH_INVALID',
    });
  });

  it('enforces password hash policy', () => {
    const policy = new DefaultPasswordHashPolicy();

    expect(policy.validate({ password: '' })).toMatchObject({ allowed: false, code: 'PASSWORD_EMPTY' });
    expect(policy.validate({ password: 'short' })).toMatchObject({ allowed: false, code: 'PASSWORD_TOO_SHORT' });
    expect(policy.validate({ password: 'password1234' })).toMatchObject({ allowed: false, code: 'PASSWORD_COMMON' });
    expect(policy.validate({
      password: 'user@dz23.com.br-2026',
      email: 'user@dz23.com.br',
    })).toMatchObject({ allowed: false, code: 'PASSWORD_CONTAINS_EMAIL' });
    expect(policy.validate({
      password: 'User One Secure 2026',
      userName: 'User One',
    })).toMatchObject({ allowed: false, code: 'PASSWORD_CONTAINS_NAME' });
    expect(policy.validate({
      password: strongPassword,
      email: 'user@dz23.com.br',
      userName: 'User One',
    })).toEqual({ allowed: true });
  });

  it('detects rehash requirement structurally', async () => {
    const oldVerifier = new Argon2PasswordVerifier({ memoryCost: 4096, timeCost: 1, parallelism: 1 });
    const newVerifier = new Argon2PasswordVerifier({ memoryCost: 8192, timeCost: 1, parallelism: 1 });
    const hash = await oldVerifier.hashPassword(strongPassword);

    expect(newVerifier.needsRehash(hash)).toBe(true);
  });

  it('AuthenticateUserUseCase fails with invalid password when verifier is provided', async () => {
    const verifier = testVerifier();
    const hash = await verifier.hashPassword(strongPassword);
    const result = await useCase(verifier).execute({
      email: 'user@dz23.com.br',
      password: 'Wrong-Horse-2026!',
      passwordHash: hash,
    });
    const serialized = JSON.stringify(result);

    expect(result).toMatchObject({
      success: false,
      code: 'LOGIN_PASSWORD_INVALID',
    });
    expect(serialized).not.toContain('Wrong-Horse-2026!');
    expect(serialized).not.toContain(hash);
  });

  it('AuthenticateUserUseCase succeeds with valid password without issuing tokens', async () => {
    const verifier = testVerifier();
    const hash = await verifier.hashPassword(strongPassword);
    const result = await useCase(verifier).execute({
      email: 'user@dz23.com.br',
      password: strongPassword,
      passwordHash: hash,
    });
    const serialized = JSON.stringify(result);

    expect(result).toMatchObject({
      success: true,
      session: {
        issued: false,
        reason: 'TOKENS_NOT_IMPLEMENTED',
      },
    });
    expect(serialized).not.toContain(strongPassword);
    expect(serialized).not.toContain(hash);
    expect(serialized).not.toContain('accessToken');
    expect(serialized).not.toContain('refreshToken');
  });
});

