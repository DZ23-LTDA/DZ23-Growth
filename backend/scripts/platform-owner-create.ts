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

export async function runPlatformOwnerCreateCommand(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const dryRun = argv.includes('--dry-run');

  try {
    const platformEnv = parsePlatformOwnerEnv(env);
    const config = ConfigService.fromEnv(env);
    const database = new DatabaseService(config);
    const credentials = new CredentialsService(
      dryRun ? new InMemoryCredentialRepository() : new CredentialRepositoryFactory(config, database),
    );
    const useCase = new CreateInitialPlatformOwnerUseCase({
      repository: dryRun ? new InMemoryPlatformOwnerRepository() : new DrizzlePlatformOwnerRepository(database),
      credentials,
      passwordVerifier: new Argon2PasswordVerifier(),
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

    console.log(JSON.stringify(result.success ? {
      success: true,
      dryRun: result.dryRun,
      created: result.created,
      tenant: { id: result.tenant.id, slug: result.tenant.slug },
      company: { id: result.company.id, slug: result.company.slug },
      user: { id: result.user.id, email: maskEmail(result.user.email), status: result.user.status },
      membership: result.membership,
    } : {
      success: false,
      code: result.code,
      message: result.message,
    }, null, 2));
    await credentials.shutdown();
    await database.shutdown();

    return result.success ? 0 : 1;
  } catch {
    console.error(JSON.stringify({
      success: false,
      code: 'PLATFORM_OWNER_ENV_INVALID',
      message: 'Platform owner command environment is invalid.',
    }, null, 2));

    return 1;
  }
}

function maskEmail(email: string): string {
  const [name, domain] = email.split('@');
  if (!name || !domain) return '***';
  return `${name.slice(0, 2)}***@${domain}`;
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  process.exit(await runPlatformOwnerCreateCommand());
}
