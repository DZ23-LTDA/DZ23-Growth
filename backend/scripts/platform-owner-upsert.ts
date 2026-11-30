import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import {
  Argon2PasswordVerifier,
  CredentialRepositoryFactory,
  CredentialsService,
  InMemoryCredentialRepository,
} from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  CreateInitialPlatformOwnerUseCase,
  DrizzlePlatformOwnerRepository,
  InMemoryPlatformOwnerRepository,
  parsePlatformOwnerEnv,
} from '../api/src/platform/index.js';

export async function runPlatformOwnerUpsertCommand(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const dryRun = argv.includes('--dry-run');
  const passwordVerifier = new Argon2PasswordVerifier();

  try {
    const platformEnv = parsePlatformOwnerEnv(env);
    const config = ConfigService.fromEnv(env);
    const database = new DatabaseService(config);
    const credentials = new CredentialsService(
      dryRun ? new InMemoryCredentialRepository() : new CredentialRepositoryFactory(config, database),
    );
    const repository = dryRun
      ? new InMemoryPlatformOwnerRepository()
      : new DrizzlePlatformOwnerRepository(database);
    const useCase = new CreateInitialPlatformOwnerUseCase({
      repository,
      credentials,
      passwordVerifier,
    });

    const result = await useCase.execute({
      email: platformEnv.PLATFORM_OWNER_EMAIL,
      name: platformEnv.PLATFORM_OWNER_NAME,
      password: platformEnv.PLATFORM_OWNER_PASSWORD,
      tenantName: platformEnv.PLATFORM_TENANT_NAME,
      tenantSlug: platformEnv.PLATFORM_TENANT_SLUG,
      companyName: platformEnv.PLATFORM_COMPANY_NAME,
      companySlug: platformEnv.PLATFORM_COMPANY_SLUG,
      nodeEnv: platformEnv.NODE_ENV,
      confirm: platformEnv.PLATFORM_OWNER_CREATE_CONFIRM === 'yes',
      dryRun,
    });

    if (!result.success) {
      console.error(JSON.stringify({
        success: false,
        code: result.code,
        message: result.message,
      }, null, 2));
      await credentials.shutdown();
      await database.shutdown();
      return 1;
    }

    let credentialRotated = false;
    if (!dryRun && !result.created.credential) {
      const existing = await credentials.getByUserId(result.user.id);
      if (!existing) {
        throw new Error('PLATFORM_OWNER_CREDENTIAL_NOT_FOUND');
      }

      const passwordHash = await passwordVerifier.hashPassword(platformEnv.PLATFORM_OWNER_PASSWORD);
      await credentials.rotatePasswordHash({
        userId: result.user.id,
        passwordHash,
        passwordAlgorithm: 'argon2id',
        passwordVersion: existing.passwordVersion + 1,
      });
      credentialRotated = true;
    }

    console.log(JSON.stringify({
      success: true,
      dryRun,
      created: result.created,
      credentialRotated,
      user: {
        id: result.user.id,
        email: maskEmail(result.user.email),
        status: result.user.status,
      },
      tenant: {
        slug: result.tenant.slug,
      },
      company: {
        slug: result.company.slug,
      },
      membership: result.membership,
    }, null, 2));

    await credentials.shutdown();
    await database.shutdown();
    return 0;
  } catch {
    console.error(JSON.stringify({
      success: false,
      code: 'PLATFORM_OWNER_UPSERT_FAILED',
      message: 'Platform owner could not be created or updated.',
    }, null, 2));

    return 1;
  }
}

function maskEmail(email: string): string {
  const [localPart = '', domain = ''] = email.split('@');
  if (!domain) {
    return '***';
  }
  const visible = localPart.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(localPart.length - visible.length, 3))}@${domain}`;
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  process.exit(await runPlatformOwnerUpsertCommand());
}
