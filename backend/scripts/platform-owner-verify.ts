import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import {
  CredentialRepositoryFactory,
  CredentialsService,
  InMemoryCredentialRepository,
} from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  DrizzlePlatformOwnerRepository,
  InMemoryPlatformOwnerRepository,
  VerifyInitialPlatformOwnerUseCase,
  parseVerifyPlatformOwnerEnv,
} from '../api/src/platform/index.js';

export async function runPlatformOwnerVerifyCommand(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const dryRun = argv.includes('--dry-run');

  try {
    const platformEnv = parseVerifyPlatformOwnerEnv(env);
    const config = ConfigService.fromEnv(env);
    const database = new DatabaseService(config);
    const credentials = new CredentialsService(
      dryRun ? new InMemoryCredentialRepository() : new CredentialRepositoryFactory(config, database),
    );
    const useCase = new VerifyInitialPlatformOwnerUseCase({
      repository: dryRun ? new InMemoryPlatformOwnerRepository() : new DrizzlePlatformOwnerRepository(database),
      credentials,
    });
    const result = await useCase.execute({
      email: platformEnv.PLATFORM_OWNER_EMAIL,
      tenantSlug: platformEnv.PLATFORM_TENANT_SLUG,
      companySlug: platformEnv.PLATFORM_COMPANY_SLUG,
      dryRun,
    });

    console.log(JSON.stringify(result, null, 2));
    await credentials.shutdown();
    await database.shutdown();

    return result.success ? 0 : 1;
  } catch {
    console.error(JSON.stringify({
      success: false,
      status: 'fail',
      code: 'PLATFORM_OWNER_VERIFY_ENV_INVALID',
      message: 'Platform owner verification environment is invalid.',
    }, null, 2));

    return 1;
  }
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  process.exit(await runPlatformOwnerVerifyCommand());
}
