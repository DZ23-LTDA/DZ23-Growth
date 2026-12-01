import { describe, expect, it } from 'vitest';

import {
  AuthenticateUserUseCase,
  InMemoryAuthAttemptRepository,
  loginInputSchema,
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

import type { AuthProvider, DefaultLoginPolicy } from '../api/src/auth/index.js';
import type {
  CompanyMembership,
  InMemoryMembershipRepositoryData,
  MembershipRole,
  TenantMembership,
} from '../api/src/membership/index.js';
import type { User } from '../api/src/users/index.js';

const now = '2026-07-02T00:00:00.000Z';

function user(status: User['status'] = 'active'): User {
  return {
    id: 'user-1',
    email: 'user@dz23.com.br',
    status,
    profile: { displayName: 'User One' },
    createdAt: now,
    updatedAt: now,
  };
}

function membershipData(role: MembershipRole = 'manager'): InMemoryMembershipRepositoryData {
  const tenantMemberships: TenantMembership[] = [{
    actorId: 'user-1',
    tenantId: 'tenant_1',
    role,
    status: 'active',
  }];
  const companyMemberships: CompanyMembership[] = [{
    actorId: 'user-1',
    tenantId: 'tenant_1',
    companyId: 'company-1',
    role,
    status: 'active',
  }];

  return { tenantMemberships, companyMemberships };
}

function authProvider(): AuthProvider {
  return {
    async resolveTenantId(input) {
      return input.tenantSlug === 'missing-tenant' ? undefined : 'tenant_1';
    },
    async resolveCompanyId(input) {
      return input.companySlug === 'company-one' ? 'company-1' : undefined;
    },
  };
}

function useCase(options: {
  users?: User[];
  memberships?: InMemoryMembershipRepositoryData;
  attempts?: InMemoryAuthAttemptRepository;
  policy?: DefaultLoginPolicy;
  provider?: AuthProvider;
} = {}) {
  const config = ConfigService.fromEnv(validEnv());
  const database = new DatabaseService(config);
  const users = new UsersService(new InMemoryUserRepository({ users: options.users ?? [user()] }));
  const membership = new MembershipService(new MembershipRepositoryFactory(config, database, {
    fallbackData: options.memberships ?? membershipData(),
  }));
  const attempts = options.attempts ?? new InMemoryAuthAttemptRepository();

  return {
    attempts,
    execute: new AuthenticateUserUseCase({
    secondFactor: noSecondFactor,
      users,
      membership,
      attempts,
      authProvider: options.provider ?? authProvider(),
      ...(options.policy ? { policy: options.policy } : {}),
    }),
  };
}

describe('segundo fator obrigatório no caso de uso de login (F1-FIX1)', () => {
  it('sem a porta secondFactor o caso de uso nem é construído (um novo ponto de login não a esquece)', () => {
    const config = ConfigService.fromEnv(validEnv());
    const database = new DatabaseService(config);
    expect(() => new AuthenticateUserUseCase({
      users: new UsersService(new InMemoryUserRepository({ users: [] })),
      membership: new MembershipService(new MembershipRepositoryFactory(config, database, { fallbackData: { tenantMemberships: [], companyMemberships: [] } })),
      attempts: new InMemoryAuthAttemptRepository(),
      authProvider: authProvider(),
    } as unknown as ConstructorParameters<typeof AuthenticateUserUseCase>[0])).toThrow('AUTH_SECOND_FACTOR_GATE_REQUIRED');
  });
});

describe('Auth login contracts', () => {
  it('normalizes login email through schema', () => {
    const parsed = loginInputSchema.parse({
      email: '  USER@DZ23.COM.BR ',
      password: 'placeholder-password',
    });

    expect(parsed.email).toBe('user@dz23.com.br');
  });

  it('rejects invalid email', async () => {
    const { execute } = useCase();
    const result = await execute.execute({
      email: 'invalid',
      password: 'placeholder-password',
    });

    expect(result).toMatchObject({
      success: false,
      code: 'LOGIN_INVALID_INPUT',
    });
  });

  it('rejects missing password placeholder', async () => {
    const { execute } = useCase();
    const result = await execute.execute({
      email: 'user@dz23.com.br',
      password: '',
    });

    expect(result).toMatchObject({
      success: false,
      code: 'LOGIN_INVALID_INPUT',
    });
  });

  it('records attempt and rejects missing user', async () => {
    const { execute, attempts } = useCase({ users: [] });
    const result = await execute.execute({
      email: 'missing@dz23.com.br',
      password: 'placeholder-password',
    });

    expect(result).toMatchObject({
      success: false,
      code: 'LOGIN_USER_NOT_FOUND',
    });
    expect(attempts.list().map((attempt) => attempt.reason)).toEqual([
      'LOGIN_REQUESTED',
      'LOGIN_USER_NOT_FOUND',
    ]);
  });

  it('blocks suspended and blocked users', async () => {
    for (const status of ['suspended', 'blocked'] as const) {
      const { execute } = useCase({ users: [user(status)] });
      const result = await execute.execute({
        email: 'user@dz23.com.br',
        password: 'placeholder-password',
      });

      expect(result).toMatchObject({
        success: false,
        code: 'LOGIN_USER_INACTIVE',
      });
    }
  });

  it('blocks when membership is missing', async () => {
    const { execute } = useCase({
      memberships: { tenantMemberships: [], companyMemberships: [] },
    });
    const result = await execute.execute({
      email: 'user@dz23.com.br',
      password: 'placeholder-password',
    });

    expect(result).toMatchObject({
      success: false,
      code: 'LOGIN_MEMBERSHIP_NOT_FOUND',
    });
  });

  it('blocks structurally after recent brute force failures', async () => {
    const attempts = new InMemoryAuthAttemptRepository();
    for (let index = 0; index < 5; index += 1) {
      await attempts.recordAttempt({
        email: 'user@dz23.com.br',
        status: 'failed',
        reason: 'LOGIN_USER_NOT_FOUND',
        passwordProvided: true,
      });
    }
    const { execute } = useCase({ attempts });
    const result = await execute.execute({
      email: 'user@dz23.com.br',
      password: 'placeholder-password',
    });

    expect(result).toMatchObject({
      success: false,
      code: 'LOGIN_BRUTE_FORCE_BLOCKED',
    });
  });

  it('returns safe structural success without issuing real tokens', async () => {
    const { execute } = useCase();
    const result = await execute.execute({
      email: 'USER@DZ23.COM.BR',
      password: 'placeholder-password',
      tenantSlug: 'tenant-one',
      companySlug: 'company-one',
    });
    const serialized = JSON.stringify(result);

    expect(result).toMatchObject({
      success: true,
      user: {
        userId: 'user-1',
        name: 'User One',
        status: 'active',
      },
      membership: {
        tenantId: 'tenant_1',
        companyIds: ['company-1'],
        effectiveRole: 'manager',
      },
      session: {
        issued: false,
        reason: 'TOKENS_NOT_IMPLEMENTED',
      },
    });
    expect(serialized).not.toContain('placeholder-password');
    expect(serialized).not.toContain('accessToken');
    expect(serialized).not.toContain('refreshToken');
    expect(serialized).not.toContain('user@dz23.com.br');
  });

  it('does not store raw password in attempts', async () => {
    const { execute, attempts } = useCase();
    await execute.execute({
      email: 'user@dz23.com.br',
      password: 'do-not-store-this-password',
    });

    expect(JSON.stringify(attempts.list())).not.toContain('do-not-store-this-password');
    expect(attempts.list().every((attempt) => typeof attempt.passwordProvided === 'boolean')).toBe(true);
  });
});
