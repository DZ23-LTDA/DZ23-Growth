import { describe, expect, it } from 'vitest';

import {
  InMemoryUserRepository,
  UserPolicy,
  UsersService,
  ValidateUserActiveUseCase,
  normalizeUserEmail,
} from '../api/src/users/index.js';

import type { User } from '../api/src/users/index.js';

const now = '2026-07-02T00:00:00.000Z';

const users: User[] = [
  {
    id: 'user-active',
    email: 'active@dz23.com.br',
    status: 'active',
    profile: {
      displayName: 'Active User',
      locale: 'pt-BR',
      timezone: 'America/Sao_Paulo',
    },
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'user-suspended',
    email: 'suspended@dz23.com.br',
    status: 'suspended',
    profile: { displayName: 'Suspended User' },
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'user-blocked',
    email: 'blocked@dz23.com.br',
    status: 'blocked',
    profile: { displayName: 'Blocked User' },
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'user-uppercase',
    email: 'UpperCase@DZ23.COM.BR',
    status: 'active',
    profile: { displayName: 'Uppercase User' },
    createdAt: now,
    updatedAt: now,
  },
];

function service(data = users): UsersService {
  return new UsersService(new InMemoryUserRepository({ users: data }));
}

describe('Users Engine', () => {
  it('validates an active user', async () => {
    await expect(service().validateUserActive({
      userId: 'user-active',
      tokenUserId: 'user-active',
    })).resolves.toMatchObject({
      valid: true,
      context: {
        userId: 'user-active',
        email: 'active@dz23.com.br',
        status: 'active',
      },
    });
  });

  it('returns not found for missing users', async () => {
    await expect(service().validateUserActive({
      userId: 'missing-user',
      tokenUserId: 'missing-user',
    })).resolves.toMatchObject({
      valid: false,
      code: 'USER_NOT_FOUND',
    });
  });

  it('blocks suspended users', async () => {
    await expect(service().validateUserActive({
      userId: 'user-suspended',
      tokenUserId: 'user-suspended',
    })).resolves.toMatchObject({
      valid: false,
      code: 'USER_SUSPENDED',
    });
  });

  it('blocks blocked users', async () => {
    await expect(service().validateUserActive({
      userId: 'user-blocked',
      tokenUserId: 'user-blocked',
    })).resolves.toMatchObject({
      valid: false,
      code: 'USER_BLOCKED',
    });
  });

  it('normalizes email lookup to lowercase', async () => {
    await expect(service().getUserByEmail('  ACTIVE@DZ23.COM.BR  ')).resolves.toMatchObject({
      id: 'user-active',
      email: 'active@dz23.com.br',
    });

    expect(normalizeUserEmail('  ACTIVE@DZ23.COM.BR  ')).toBe('active@dz23.com.br');
  });

  it('requires stored email to be normalized before authentication', async () => {
    await expect(service().validateUserActive({
      email: 'uppercase@dz23.com.br',
      tokenUserId: 'user-uppercase',
    })).resolves.toMatchObject({
      valid: false,
      code: 'USER_EMAIL_NOT_NORMALIZED',
    });
  });

  it('blocks divergent token user id', async () => {
    await expect(service().validateUserActive({
      userId: 'user-active',
      tokenUserId: 'another-user',
    })).resolves.toMatchObject({
      valid: false,
      code: 'USER_ID_MISMATCH',
    });
  });

  it('builds a safe user context', async () => {
    const result = await service().buildUserContext({
      userId: 'user-active',
      tokenUserId: 'user-active',
    });

    expect(result).toMatchObject({
      valid: true,
      context: {
        userId: 'user-active',
        profile: {
          displayName: 'Active User',
        },
      },
    });
  });

  it('does not leak sensitive fields into policy results', () => {
    const userWithSensitiveFields = {
      id: 'user-sensitive',
      email: 'sensitive@dz23.com.br',
      status: 'active',
      profile: { displayName: 'Sensitive User' },
      createdAt: now,
      updatedAt: now,
      passwordHash: 'must-not-leak',
      refreshToken: 'must-not-leak',
    } as User & { passwordHash: string; refreshToken: string };

    const result = new UserPolicy().validateActive({
      user: userWithSensitiveFields,
      tokenUserId: 'user-sensitive',
    });

    expect(JSON.stringify(result)).not.toContain('must-not-leak');
  });

  it('wraps validation in a use case without adding login behavior', async () => {
    const useCase = new ValidateUserActiveUseCase(service());

    await expect(useCase.execute({
      userId: 'user-active',
      tokenUserId: 'user-active',
    })).resolves.toMatchObject({
      valid: true,
    });
  });
});

