import { describe, expect, it } from 'vitest';

import {
  AuthenticateUserUseCase,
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

import type { AuthProvider, SelectableTenant } from '../api/src/auth/index.js';
import type { InMemoryMembershipRepositoryData } from '../api/src/membership/index.js';
import type { User } from '../api/src/users/index.js';

const now = '2026-08-22T00:00:00.000Z';
const password = 'placeholder-password';

/**
 * Belonging to two companies used to be indistinguishable from having no
 * membership at all: the tenant could not be resolved, and the caller was told
 * the password was wrong.
 */
describe('login with more than one company', () => {
  it('asks which company instead of claiming the credentials are invalid', async () => {
    const { execute } = useCase({ tenants: twoTenants() });

    const result = await execute.execute({ email: 'user@dz23.com.br', password });

    expect(result).toMatchObject({
      success: false,
      code: 'LOGIN_TENANT_SELECTION_REQUIRED',
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.selectableTenants).toEqual(twoTenants());
    expect(result.code).not.toBe('LOGIN_PASSWORD_INVALID');
  });

  it('records the attempt as denied, not as a failed password', async () => {
    const { execute, attempts } = useCase({ tenants: twoTenants() });

    await execute.execute({ email: 'user@dz23.com.br', password });
    const recorded = attempts.list();

    expect(recorded.some((attempt) => attempt.reason === 'LOGIN_TENANT_SELECTION_REQUIRED')).toBe(true);
    expect(recorded.some((attempt) => attempt.reason === 'LOGIN_PASSWORD_INVALID')).toBe(false);
  });

  it('signs in normally once the company is named', async () => {
    const { execute } = useCase({ tenants: twoTenants() });

    const result = await execute.execute({ email: 'user@dz23.com.br', password, tenantSlug: 'tenant-one' });

    expect(result.success).toBe(true);
  });

  it('still reports a missing membership when the actor belongs to none', async () => {
    const { execute } = useCase({ tenants: [] });

    const result = await execute.execute({ email: 'user@dz23.com.br', password });

    expect(result).toMatchObject({ success: false, code: 'LOGIN_MEMBERSHIP_NOT_FOUND' });
  });

  it('keeps the old behaviour when the provider cannot list companies', async () => {
    const { execute } = useCase({ tenants: twoTenants(), omitLister: true });

    const result = await execute.execute({ email: 'user@dz23.com.br', password });

    expect(result).toMatchObject({ success: false, code: 'LOGIN_MEMBERSHIP_NOT_FOUND' });
  });

  it('never asks anything of the common case with a single company', async () => {
    const { execute } = useCase({ tenants: [twoTenants()[0]!] });

    const result = await execute.execute({ email: 'user@dz23.com.br', password });

    expect(result.success).toBe(true);
  });
});

function twoTenants(): SelectableTenant[] {
  return [
    { id: 'tenant_1', slug: 'tenant-one', name: 'Loja Centro' },
    { id: 'tenant_2', slug: 'tenant-two', name: 'Loja Norte' },
  ];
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
  return {
    tenantMemberships: [{ actorId: 'user-1', tenantId: 'tenant_1', role: 'manager', status: 'active' }],
    companyMemberships: [{ actorId: 'user-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' }],
  };
}

function useCase(options: { tenants: SelectableTenant[]; omitLister?: boolean }) {
  const config = ConfigService.fromEnv(validEnv());
  const database = new DatabaseService(config);
  const users = new UsersService(new InMemoryUserRepository({ users: [user()] }));
  const membership = new MembershipService(new MembershipRepositoryFactory(config, database, {
    fallbackData: membershipData(),
  }));
  const attempts = new InMemoryAuthAttemptRepository();

  const provider: AuthProvider = {
    // Mirrors production: without an explicit slug the tenant can only be
    // resolved when the actor belongs to exactly one company.
    async resolveTenantId(input) {
      if (input.tenantSlug) return input.tenantSlug === 'tenant-one' ? 'tenant_1' : 'tenant_2';
      return options.tenants.length === 1 ? options.tenants[0]!.id : undefined;
    },
    ...(options.omitLister ? {} : { listSelectableTenants: async () => options.tenants }),
  };

  return {
    attempts,
    execute: new AuthenticateUserUseCase({ secondFactor: noSecondFactor, users, membership, attempts, authProvider: provider }),
  };
}
