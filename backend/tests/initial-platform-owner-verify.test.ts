import { describe, expect, it, vi } from 'vitest';

import {
  Argon2PasswordVerifier,
  CredentialsService,
  InMemoryCredentialRepository,
} from '../api/src/auth/index.js';
import {
  CreateInitialPlatformOwnerUseCase,
  InMemoryPlatformOwnerRepository,
  VerifyInitialPlatformOwnerUseCase,
  maskEmail,
  parseVerifyPlatformOwnerEnv,
} from '../api/src/platform/index.js';
import { runPlatformOwnerVerifyCommand } from '../scripts/platform-owner-verify.js';
import { validEnv } from './helpers/env.js';

const password = 'UltraSecurePassphrase!2026';

function validInput() {
  return {
    email: 'owner@dz23.com.br',
    tenantSlug: 'dz23',
    companySlug: 'dz23-admin',
    dryRun: false,
  };
}

async function validContext() {
  const repository = new InMemoryPlatformOwnerRepository();
  const credentials = new CredentialsService(new InMemoryCredentialRepository());
  const passwordVerifier = new Argon2PasswordVerifier();
  const createUseCase = new CreateInitialPlatformOwnerUseCase({
    repository,
    credentials,
    passwordVerifier,
  });
  await createUseCase.execute({
    email: 'owner@dz23.com.br',
    name: 'DZ23 Owner',
    password,
    tenantName: 'DZ23',
    tenantSlug: 'dz23',
    companyName: 'DZ23 Admin',
    companySlug: 'dz23-admin',
    nodeEnv: 'test',
    confirm: false,
    dryRun: false,
  });

  return { repository, credentials };
}

function verifyUseCase(
  repository: InMemoryPlatformOwnerRepository,
  credentials = new CredentialsService(new InMemoryCredentialRepository()),
  permissions?: ConstructorParameters<typeof VerifyInitialPlatformOwnerUseCase>[0]['permissions'],
) {
  return new VerifyInitialPlatformOwnerUseCase({
    repository,
    credentials,
    ...(permissions ? { permissions } : {}),
  });
}

describe('Initial platform owner verification', () => {
  it('passes for a valid platform owner', async () => {
    const { repository, credentials } = await validContext();
    const result = await verifyUseCase(repository, credentials).execute(validInput());

    expect(result).toMatchObject({
      success: true,
      status: 'ok',
      email: maskEmail('owner@dz23.com.br'),
      tenantSlug: 'dz23',
      companySlug: 'dz23-admin',
      role: 'platform_owner',
      permissionsSummary: {
        platformAdmin: true,
        platformRead: true,
      },
      adminMasterAccess: 'allowed',
    });
    expect(JSON.stringify(result)).not.toContain(password);
    expect(JSON.stringify(result)).not.toContain('passwordHash');
  });

  it('fails when user is missing', async () => {
    const result = await verifyUseCase(new InMemoryPlatformOwnerRepository()).execute(validInput());

    expect(result).toMatchObject({
      success: false,
      code: 'PLATFORM_OWNER_USER_NOT_FOUND',
    });
  });

  it('fails when tenant is missing', async () => {
    const repository = new InMemoryPlatformOwnerRepository({
      users: [{ id: 'user-1', email: 'owner@dz23.com.br', name: 'Owner', status: 'active' }],
    });
    const result = await verifyUseCase(repository).execute(validInput());

    expect(result).toMatchObject({
      success: false,
      code: 'PLATFORM_OWNER_TENANT_NOT_FOUND',
    });
  });

  it('fails when company is missing', async () => {
    const repository = new InMemoryPlatformOwnerRepository({
      users: [{ id: 'user-1', email: 'owner@dz23.com.br', name: 'Owner', status: 'active' }],
      tenants: [{ id: 'tenant-1', slug: 'dz23', name: 'DZ23', status: 'active' }],
    });
    const result = await verifyUseCase(repository).execute(validInput());

    expect(result).toMatchObject({
      success: false,
      code: 'PLATFORM_OWNER_COMPANY_NOT_FOUND',
    });
  });

  it('fails when membership is missing', async () => {
    const { repository, credentials } = await validContext();
    const missingMembershipRepository = new InMemoryPlatformOwnerRepository({
      users: [{ id: 'user-1', email: 'owner@dz23.com.br', name: 'Owner', status: 'active' }],
      tenants: [{ id: 'tenant-1', slug: 'dz23', name: 'DZ23', status: 'active' }],
      companies: [{
        id: 'company-1',
        tenantId: 'tenant-1',
        slug: 'dz23-admin',
        name: 'DZ23 Admin',
        status: 'active',
      }],
    });
    const result = await verifyUseCase(missingMembershipRepository, credentials).execute(validInput());

    expect(repository).toBeDefined();
    expect(result).toMatchObject({
      success: false,
      code: 'PLATFORM_OWNER_MEMBERSHIP_NOT_FOUND',
    });
  });

  it('fails when role is not platform_owner', async () => {
    const repository = new InMemoryPlatformOwnerRepository({
      users: [{ id: 'user-1', email: 'owner@dz23.com.br', name: 'Owner', status: 'active' }],
      tenants: [{ id: 'tenant-1', slug: 'dz23', name: 'DZ23', status: 'active' }],
      companies: [{
        id: 'company-1',
        tenantId: 'tenant-1',
        slug: 'dz23-admin',
        name: 'DZ23 Admin',
        status: 'active',
      }],
      tenantMemberships: [{
        id: 'membership-1',
        tenantId: 'tenant-1',
        userId: 'user-1',
        role: 'manager',
        status: 'active',
      }],
      companyMemberships: [{
        id: 'membership-2',
        tenantId: 'tenant-1',
        companyId: 'company-1',
        userId: 'user-1',
        role: 'manager',
        status: 'active',
      }],
    });
    const credentials = new CredentialsService(new InMemoryCredentialRepository({
      credentials: [{
        id: 'credential-1',
        userId: 'user-1',
        passwordHash: await new Argon2PasswordVerifier().hashPassword(password),
        passwordAlgorithm: 'argon2id',
        passwordVersion: 1,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }],
    }));
    const result = await verifyUseCase(repository, credentials).execute(validInput());

    expect(result).toMatchObject({
      success: false,
      code: 'PLATFORM_OWNER_ROLE_INVALID',
    });
  });

  it('fails when platform permission is missing', async () => {
    const { repository, credentials } = await validContext();
    const result = await verifyUseCase(repository, credentials, ['company:read']).execute(validInput());

    expect(result).toMatchObject({
      success: false,
      code: 'PLATFORM_OWNER_PERMISSION_DENIED',
    });
  });

  it('fails when credential is missing', async () => {
    const { repository } = await validContext();
    const result = await verifyUseCase(repository).execute(validInput());

    expect(result).toMatchObject({
      success: false,
      code: 'PLATFORM_OWNER_CREDENTIAL_NOT_FOUND',
    });
  });

  it('command dry-run output is safe and masked', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exitCode = await runPlatformOwnerVerifyCommand(validEnv({
      PLATFORM_OWNER_EMAIL: 'owner@dz23.com.br',
      PLATFORM_TENANT_SLUG: 'dz23',
      PLATFORM_COMPANY_SLUG: 'dz23-admin',
    }), ['--dry-run']);
    const output = log.mock.calls.map((call) => call.join(' ')).join('\n');

    expect(exitCode).toBe(0);
    expect(output).toContain(maskEmail('owner@dz23.com.br'));
    expect(output).not.toContain('owner@dz23.com.br');
    expect(output).not.toContain(password);
    expect(output).not.toContain('passwordHash');
    expect(output).not.toContain('token');

    log.mockRestore();
    error.mockRestore();
  });

  it('fails when verify env is missing', () => {
    expect(() => parseVerifyPlatformOwnerEnv({})).toThrow();
  });
});
