import { describe, expect, it, vi } from 'vitest';

import {
  Argon2PasswordVerifier,
  CredentialsService,
  InMemoryCredentialRepository,
} from '../api/src/auth/index.js';
import {
  CreateInitialPlatformOwnerUseCase,
  InMemoryPlatformOwnerRepository,
  parsePlatformOwnerEnv,
} from '../api/src/platform/index.js';
import { runPlatformOwnerCreateCommand } from '../scripts/platform-owner-create.js';
import { validEnv } from './helpers/env.js';

const strongPassword = 'UltraSecurePassphrase!2026';

function input(overrides: Partial<Parameters<CreateInitialPlatformOwnerUseCase['execute']>[0]> = {}) {
  return {
    email: 'owner@dz23.com.br',
    name: 'DZ23 Owner',
    password: strongPassword,
    tenantName: 'DZ23',
    tenantSlug: 'dz23',
    companyName: 'DZ23 Admin',
    companySlug: 'dz23-admin',
    nodeEnv: 'test',
    confirm: false,
    dryRun: false,
    ...overrides,
  };
}

function createContext() {
  const repository = new InMemoryPlatformOwnerRepository();
  const credentials = new CredentialsService(new InMemoryCredentialRepository());
  const useCase = new CreateInitialPlatformOwnerUseCase({
    repository,
    credentials,
    passwordVerifier: new Argon2PasswordVerifier(),
  });

  return { repository, credentials, useCase };
}

function commandEnv(overrides: NodeJS.ProcessEnv = {}) {
  return validEnv({
    PLATFORM_OWNER_EMAIL: 'owner@dz23.com.br',
    PLATFORM_OWNER_NAME: 'DZ23 Owner',
    PLATFORM_OWNER_PASSWORD: strongPassword,
    PLATFORM_TENANT_NAME: 'DZ23',
    PLATFORM_TENANT_SLUG: 'dz23',
    PLATFORM_COMPANY_NAME: 'DZ23 Admin',
    PLATFORM_COMPANY_SLUG: 'dz23-admin',
    ...overrides,
  });
}

describe('Initial platform owner seed', () => {
  it('fails when required environment is missing', () => {
    expect(() => parsePlatformOwnerEnv({})).toThrow();
  });

  it('rejects weak passwords safely', async () => {
    const { useCase } = createContext();
    const result = await useCase.execute(input({ password: 'weak' }));

    expect(result).toMatchObject({
      success: false,
      code: 'PLATFORM_OWNER_PASSWORD_INVALID',
    });
    expect(JSON.stringify(result)).not.toContain('weak');
  });

  it('rejects a password known from a breach', async () => {
    const { useCase } = createContext();
    await expect(useCase.execute(input({ password: 'jesuscristo123' }))).resolves.toMatchObject({ success: false, code: 'PLATFORM_OWNER_PASSWORD_INVALID' });
  });

  it('creates tenant, company, user, credential and memberships', async () => {
    const { repository, credentials, useCase } = createContext();
    const result = await useCase.execute(input());

    expect(result).toMatchObject({
      success: true,
      created: {
        tenant: true,
        company: true,
        user: true,
        credential: true,
        tenantMembership: true,
        companyMembership: true,
      },
      membership: {
        tenantRole: 'platform_owner',
        companyRole: 'platform_owner',
      },
    });

    const user = await repository.findUserByEmail('owner@dz23.com.br');
    expect(user).toBeDefined();
    const credential = await credentials.getByUserId(user?.id ?? '');
    expect(credential).toBeDefined();
    expect(credential?.passwordHash).not.toBe(strongPassword);
    expect(JSON.stringify(result)).not.toContain(strongPassword);
    expect(JSON.stringify(result)).not.toContain('passwordHash');
  });

  it('is idempotent and does not duplicate existing records', async () => {
    const { useCase } = createContext();
    const first = await useCase.execute(input());
    const second = await useCase.execute(input());

    expect(first).toMatchObject({ success: true });
    expect(second).toMatchObject({
      success: true,
      created: {
        tenant: false,
        company: false,
        user: false,
        credential: false,
        tenantMembership: false,
        companyMembership: false,
      },
    });
  });

  it('requires explicit confirmation in production', async () => {
    const { useCase } = createContext();
    const result = await useCase.execute(input({ nodeEnv: 'production', confirm: false }));

    expect(result).toMatchObject({
      success: false,
      code: 'PLATFORM_OWNER_CONFIRMATION_REQUIRED',
    });
  });

  it('dry-run returns a safe plan without persisting', async () => {
    const { repository, credentials, useCase } = createContext();
    const result = await useCase.execute(input({ dryRun: true }));

    expect(result).toMatchObject({
      success: true,
      dryRun: true,
      created: {
        tenant: true,
        company: true,
        user: true,
        credential: true,
        tenantMembership: true,
        companyMembership: true,
      },
    });
    expect(await repository.findUserByEmail('owner@dz23.com.br')).toBeUndefined();
    expect(await credentials.getByUserId('dry-run-user')).toBeUndefined();
  });

  it('command output does not contain password or hashes', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const exitCode = await runPlatformOwnerCreateCommand(commandEnv(), ['--dry-run']);
    const output = log.mock.calls.map((call) => call.join(' ')).join('\n');

    expect(exitCode).toBe(0);
    expect(output).toContain('"success": true');
    expect(output).not.toContain(strongPassword);
    expect(output).not.toContain('passwordHash');
    expect(output).not.toContain('hash');

    log.mockRestore();
    error.mockRestore();
  });
});
