import { createBillingPlansFromEnv } from '../../api/src/billing/index.js';
import { DrizzleBillingPersistenceClient, DrizzleBillingRepository } from '../../api/src/billing/repositories/index.js';
import { ConfigService } from '../../api/src/config/config.service.js';
import { DatabaseService } from '../../api/src/database/index.js';
import { validEnv } from './env.js';

import type { BillingPlanCode } from '../../api/src/billing/index.js';

/**
 * F0-G (B3): `plans` e `plan_features` são catálogo global, sem RLS; o dz23_app só LÊ. Quem
 * semeia é o migrador (como o CMD da imagem faz com billing-plans-seed). As suítes de
 * integração que precisam de um plano gravado semeiam por aqui, com a URL do migrador.
 */
export async function ensureBillingPlansAsMigrator(migrationUrl: string, codes: readonly BillingPlanCode[]): Promise<void> {
  const config = ConfigService.fromEnv(validEnv({
    DATABASE_URL: migrationUrl,
    DATABASE_POOL_MAX: '2',
    DATABASE_CONNECTION_TIMEOUT: '5000',
    DATABASE_STATEMENT_TIMEOUT: '10000',
  }));
  const database = new DatabaseService(config);
  try {
    const repository = new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(database));
    const catalog = createBillingPlansFromEnv(config.env);
    for (const code of codes) {
      if (!(await repository.getPlanByCode(code))) await repository.upsertPlan(catalog.find((plan) => plan.code === code)!);
    }
  } finally {
    await database.shutdown();
  }
}
