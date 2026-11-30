import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  BillingRepositoryFactory,
  SeedBillingPlansUseCase,
} from '../api/src/billing/index.js';

const config = ConfigService.fromEnv();
const database = new DatabaseService(config);

try {
  const factory = new BillingRepositoryFactory(config, database);
  const { repository } = await factory.create();
  const result = await new SeedBillingPlansUseCase(repository, config.env).execute();

  console.log(JSON.stringify({
    ok: true,
    plansUpserted: result.plansUpserted,
    featuresUpserted: result.featuresUpserted,
    planCodes: result.planCodes,
  }, null, 2));
} catch (error) {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : 'BILLING_PLAN_SEED_FAILED';
  console.error(JSON.stringify({
    ok: false,
    code,
    message: 'Billing plan seed failed.',
  }, null, 2));
  process.exitCode = 1;
} finally {
  await database.shutdown();
}
