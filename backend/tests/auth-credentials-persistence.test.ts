import { describe, expect, it } from 'vitest';

import {
  Argon2PasswordVerifier,
  AuthenticateUserUseCase,
  CredentialsService,
  DrizzleCredentialRepository,
  InMemoryAuthAttemptRepository,
  InMemoryCredentialRepository,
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

import type {
  AuthProvider,
  CredentialPersistenceClient,
  CredentialPersistenceRow,
  PasswordHash,
} from '../api/src/auth/index.js';
import type {
  CompanyMembership,
  InMemoryMembershipRepositoryData,
  TenantMembership,
} from '../api/src/membership/index.js';
import type { User } from '../api/src/users/index.js';

const now = '2026-07-02T00:00:00.000Z';
const password = 'Correct-Horse-2026!';

class FakeCredentialPersistenceClient implements CredentialPersistenceClient {
  readonly rows = new Map<string, CredentialPersistenceRow>();

  constructor(private readonly fail = false) {}

  async findByUserId(userId: string): Promise<CredentialPersistenceRow | undefined> {
    this.throwIfFailed();

    return this.rows.get(userId);
  }

  async upsertPasswordHash(input: Parameters<CredentialPersistenceClient['upsertPasswordHash']>[0]): Promise<CredentialPersistenceRow> {
    this.throwIfFailed();

    const existing = this.rows.get(input.userId);
    const row: CredentialPersistenceRow = {
      id: existing?.id ?? `credential-${input.userId}`,
      userId: input.userId,
      passwordHash: input.passwordHash,
      passwordAlgorithm: input.passwordAlgorithm,
      passwordVersion: input.passwordVersion,
      status: input.status ?? 'active',
      createdAt: existing?.createdAt ?? new Date(now),
      updatedAt: new Date(now),
      rotatedAt: existing?.rotatedAt,
      lastVerifiedAt: existing?.lastVerifiedAt,
    };
    this.rows.set(input.userId, row);

    return row;
  }

  async markVerified(input: Parameters<CredentialPersistenceClient['markVerified']>[0]): Promise<CredentialPersistenceRow | undefined> {
    this.throwIfFailed();

    const existing = this.rows.get(input.userId);
    if (!existing) {
      return undefined;
    }

    const row: CredentialPersistenceRow = {
      ...existing,
      lastVerifiedAt: input.verifiedAt ?? new Date(now),
      updatedAt: new Date(now),
    };
    this.rows.set(input.userId, row);

    return row;
  }

  async rotatePasswordHash(input: Parameters<CredentialPersistenceClient['rotatePasswordHash']>[0]): Promise<CredentialPersistenceRow> {
    this.throwIfFailed();

    const existing = this.rows.get(input.userId);
    const row: CredentialPersistenceRow = {
      id: existing?.id ?? `credential-${input.userId}`,
      userId: input.userId,
      passwordHash: input.passwordHash,
      passwordAlgorithm: input.passwordAlgorithm,
      passwordVersion: input.passwordVersion,
      status: 'active',
      createdAt: existing?.createdAt ?? new Date(now),
      updatedAt: new Date(now),
      rotatedAt: input.rotatedAt ?? new Date(now),
      lastVerifiedAt: null,
    };
    this.rows.set(input.userId, row);

    return row;
  }

  private throwIfFailed(): void {
    if (this.fail) {
      throw new Error('database unavailable with hidden hash value');
    }
  }
}

function verifier(): Argon2PasswordVerifier {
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

async function loginUseCase(credentials: CredentialsService, passwordVerifier = verifier()): Promise<AuthenticateUserUseCase> {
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
    credentials,
    passwordVerifier,
  });
}

describe('Auth credentials persistence contract', () => {
  it('saves and gets credential by user id without exposing hash in service validation', async () => {
    const hash = await verifier().hashPassword(password);
    const repository = new InMemoryCredentialRepository();
    const service = new CredentialsService(repository);

    await service.savePasswordHash({
      userId: 'user-1',
      passwordHash: hash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
    });

    const credential = await service.getByUserId('user-1');
    const validation = await service.verifyPassword({
      userId: 'user-1',
      password,
      passwordVerifier: verifier(),
    });

    expect(credential).toMatchObject({
      userId: 'user-1',
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
      status: 'active',
    });
    expect(validation).toMatchObject({ valid: true });
    expect(JSON.stringify(validation)).not.toContain(hash);
  });

  it('marks credentials as verified', async () => {
    const hash = await verifier().hashPassword(password);
    const service = new CredentialsService(new InMemoryCredentialRepository({
      credentials: [{
        id: 'credential-1',
        userId: 'user-1',
        passwordHash: hash,
        passwordAlgorithm: 'argon2id',
        passwordVersion: 1,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      }],
    }));

    const credential = await service.markVerified({
      userId: 'user-1',
      verifiedAt: new Date('2026-07-02T01:00:00.000Z'),
    });

    expect(credential).toMatchObject({
      userId: 'user-1',
      lastVerifiedAt: '2026-07-02T01:00:00.000Z',
    });
  });

  it('rotates password hash and clears last verification timestamp', async () => {
    const firstHash = await verifier().hashPassword(password);
    const secondHash = await verifier().hashPassword('Another-Horse-2026!');
    const service = new CredentialsService(new InMemoryCredentialRepository({
      credentials: [{
        id: 'credential-1',
        userId: 'user-1',
        passwordHash: firstHash,
        passwordAlgorithm: 'argon2id',
        passwordVersion: 1,
        status: 'active',
        createdAt: now,
        updatedAt: now,
        lastVerifiedAt: now,
      }],
    }));

    const rotated = await service.rotatePasswordHash({
      userId: 'user-1',
      passwordHash: secondHash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 2,
      rotatedAt: new Date('2026-07-02T02:00:00.000Z'),
    });

    expect(rotated).toMatchObject({
      userId: 'user-1',
      passwordAlgorithm: 'argon2id',
      passwordVersion: 2,
      rotatedAt: '2026-07-02T02:00:00.000Z',
    });
    expect(rotated.lastVerifiedAt).toBeUndefined();
    expect(rotated.passwordHash).toBe(secondHash);
  });

  it('normalizes missing and disabled credential states', async () => {
    const hash = await verifier().hashPassword(password);
    const missingService = new CredentialsService(new InMemoryCredentialRepository());

    await expect(missingService.verifyPassword({
      userId: 'missing',
      password,
      passwordVerifier: verifier(),
    })).resolves.toMatchObject({
      valid: false,
      code: 'CREDENTIAL_NOT_FOUND',
    });

    for (const status of ['inactive', 'revoked', 'rotating'] as const) {
      const service = new CredentialsService(new InMemoryCredentialRepository({
        credentials: [{
          id: `credential-${status}`,
          userId: 'user-1',
          passwordHash: hash,
          passwordAlgorithm: 'argon2id',
          passwordVersion: 1,
          status,
          createdAt: now,
          updatedAt: now,
        }],
      }));

      await expect(service.verifyPassword({
        userId: 'user-1',
        password,
        passwordVerifier: verifier(),
      })).resolves.toMatchObject({
        valid: false,
      });
    }
  });

  it('supports Drizzle repository through a fake persistence client', async () => {
    const hash = await verifier().hashPassword(password);
    const client = new FakeCredentialPersistenceClient();
    const repository = new DrizzleCredentialRepository(client);

    const saved = await repository.savePasswordHash({
      userId: 'user-1',
      passwordHash: hash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
    });
    const found = await repository.getByUserId('user-1');
    const verified = await repository.markVerified({ userId: 'user-1', verifiedAt: new Date(now) });
    const rotated = await repository.rotatePasswordHash({
      userId: 'user-1',
      passwordHash: 'new-hash' as PasswordHash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 2,
      rotatedAt: new Date(now),
    });

    expect(saved).toMatchObject({ userId: 'user-1', status: 'active' });
    expect(found).toMatchObject({ userId: 'user-1', passwordHash: hash });
    expect(verified).toMatchObject({ lastVerifiedAt: now });
    expect(rotated).toMatchObject({ passwordVersion: 2, rotatedAt: now });
  });

  it('normalizes persistence failures without leaking hash material', async () => {
    const repository = new DrizzleCredentialRepository(new FakeCredentialPersistenceClient(true));
    const hash = '$argon2id$sensitive-hash-material' as PasswordHash;

    await expect(repository.savePasswordHash({
      userId: 'user-1',
      passwordHash: hash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
    })).rejects.toMatchObject({
      code: 'CREDENTIALS_UNAVAILABLE',
    });

    await expect(repository.savePasswordHash({
      userId: 'user-1',
      passwordHash: hash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
    })).rejects.not.toThrow(hash);
  });

  it('AuthenticateUserUseCase succeeds with CredentialsService and marks verification', async () => {
    const passwordVerifier = verifier();
    const hash = await passwordVerifier.hashPassword(password);
    const repository = new InMemoryCredentialRepository();
    const credentials = new CredentialsService(repository);
    await credentials.savePasswordHash({
      userId: 'user-1',
      passwordHash: hash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
    });

    const result = await (await loginUseCase(credentials, passwordVerifier)).execute({
      email: 'user@dz23.com.br',
      password,
    });
    const credential = await credentials.getByUserId('user-1');
    const serialized = JSON.stringify(result);

    expect(result).toMatchObject({
      success: true,
      session: {
        issued: false,
        reason: 'TOKENS_NOT_IMPLEMENTED',
      },
    });
    expect(credential?.lastVerifiedAt).toBeDefined();
    expect(serialized).not.toContain(password);
    expect(serialized).not.toContain(hash);
  });

  it('AuthenticateUserUseCase fails with invalid credential password without leaking secrets', async () => {
    const passwordVerifier = verifier();
    const hash = await passwordVerifier.hashPassword(password);
    const credentials = new CredentialsService(new InMemoryCredentialRepository({
      credentials: [{
        id: 'credential-1',
        userId: 'user-1',
        passwordHash: hash,
        passwordAlgorithm: 'argon2id',
        passwordVersion: 1,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      }],
    }));

    const result = await (await loginUseCase(credentials, passwordVerifier)).execute({
      email: 'user@dz23.com.br',
      password: 'Wrong-Horse-2026!',
    });
    const serialized = JSON.stringify(result);

    expect(result).toMatchObject({
      success: false,
      code: 'LOGIN_PASSWORD_INVALID',
    });
    expect(serialized).not.toContain('Wrong-Horse-2026!');
    expect(serialized).not.toContain(hash);
  });
});
