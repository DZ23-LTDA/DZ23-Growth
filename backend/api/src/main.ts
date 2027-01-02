import { buildApp } from './app.js';
import { AiMemoryAuditRepositoryFactory, AiMemoryAuditService, createQdrantMemoryService } from './ai/memory/index.js';
import {
  SofiaForgetAuditRepositoryFactory,
  SofiaForgetAuditService,
  SofiaForgetIdempotencyRepositoryFactory,
  SofiaForgetIdempotencyService,
  SofiaOrchestratorRepositoryFactory,
  SofiaOrchestratorService,
} from './ai/sofia/index.js';
import {
  AccountFlowRepositoryFactory,
  AccountFlowService,
  AuthAttemptRepositoryFactory,
  AuthAttemptsService,
  AuthSessionAuditRepositoryFactory,
  AuthSessionAuditService,
  CredentialRepositoryFactory,
  CredentialsService,
  SessionRepositoryFactory,
  SessionsService,
} from './auth/index.js';
import { warnPortalPlanChange } from './billing/webhooks/webhook-endpoint-check.js';
import {
  CompaniesService,
  CompanyPolicy,
  CompanyRepositoryFactory,
  CompanySettingsRepository,
  CompanySettingsService,
} from './companies/index.js';
import { ConfigService } from './config/config.service.js';
import { logShutdown, logShutdownError, logStartup, logUnhandledRejection, warnMissingTrustProxy } from './core/logger.js';
import { DatabaseService } from './database/index.js';
import { startProductionGates } from './fiscal/homologation-replies.js';
import { MembershipRepositoryFactory, MembershipService } from './membership/index.js';
import { warnUntilReleased } from './privacy/retention/recovery-state.js';
import { RedisService } from './redis/index.js';
import { StorageService } from './storage/index.js';
import { UserRepositoryFactory, UsersService } from './users/index.js';

const config = ConfigService.fromEnv();
const database = new DatabaseService(config);
const redis = new RedisService(config);
const storage = new StorageService(config);
const aiMemory = createQdrantMemoryService(config);
const aiMemoryAudit = new AiMemoryAuditService(new AiMemoryAuditRepositoryFactory(config, database));
const sofiaForgetAudit = new SofiaForgetAuditService(new SofiaForgetAuditRepositoryFactory(config, database));
const sofiaForgetIdempotency = new SofiaForgetIdempotencyService(
  new SofiaForgetIdempotencyRepositoryFactory(config, database),
);
const sofiaOrchestrator = new SofiaOrchestratorService(new SofiaOrchestratorRepositoryFactory(config, database));
const users = new UsersService(new UserRepositoryFactory(config, database));
const credentials = new CredentialsService(new CredentialRepositoryFactory(config, database));
const authAttempts = new AuthAttemptsService(new AuthAttemptRepositoryFactory(config, database));
const accountFlows = new AccountFlowService(new AccountFlowRepositoryFactory(config, database));
const authSessionAudit = new AuthSessionAuditService(new AuthSessionAuditRepositoryFactory(config, database));
const sessions = new SessionsService(new SessionRepositoryFactory(config, database), authSessionAudit);
const membership = new MembershipService(new MembershipRepositoryFactory(config, database));
const companies = new CompaniesService(new CompanyRepositoryFactory(config, database), new CompanyPolicy(), membership);
const companySettings = new CompanySettingsService(new CompanySettingsRepository(database), companies);
const app = await buildApp(
  config,
  database,
  redis,
  storage,
  undefined,
  aiMemory,
  aiMemoryAudit,
  sofiaForgetAudit,
  sofiaForgetIdempotency,
  sofiaOrchestrator,
  users,
  membership,
  companies,
  companySettings,
  credentials,
  authAttempts,
  accountFlows,
  authSessionAudit,
  sessions,
);
startProductionGates(config.get('FISCAL_RETORNOS_HOMOLOGACAO_DIR'), app.log);
let shuttingDown = false;

try {
  await app.listen({
    host: config.get('HOST'),
    port: config.get('PORT'),
  });
  logStartup(app.log, config.env);
  warnMissingTrustProxy(app.log, config.env);
  if (config.env.NODE_ENV === 'production') {
    void warnPortalPlanChange(app.billing.portalAllowsPlanChange, (event, message) => app.log.warn({ event }, message));
  }
  void warnUntilReleased(app.log, database);
} catch (error) {
  // F0-G3 item 4: o erro vai em `err`, pelo serializador único (sem consulta nem parâmetros).
  app.log.error({ event: 'app_start_failed', err: error });
  process.exit(1);
}

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  logShutdown(app.log, signal);

  try {
    await sofiaForgetAudit.shutdown();
    await sofiaForgetIdempotency.shutdown();
    await sofiaOrchestrator.shutdown();
    await authAttempts.shutdown();
    await accountFlows.shutdown();
    await authSessionAudit.shutdown();
    await credentials.shutdown();
    await sessions.shutdown();
    await users.shutdown();
    await membership.shutdown();
    await companies.shutdown();
    await aiMemoryAudit.shutdown();
    await aiMemory.shutdown();
    await storage.shutdown();
    await redis.shutdown();
    await database.shutdown();
    await app.close();
    process.exit(0);
  } catch (error) {
    logShutdownError(app.log, error);
    process.exit(1);
  }
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

/**
 * Logged, not fatal.
 *
 * This used to call shutdown(), which closes every dependency and exits 0. A
 * single unhandled rejection anywhere — including background polls that have
 * nothing to do with the request being served — therefore dropped every
 * in-flight request, on a single-replica deployment, and exited with a status
 * the orchestrator reads as a clean stop.
 *
 * An unhandled rejection means one promise lost its error, not that the process
 * state is corrupt. Only uncaughtException justifies tearing the process down.
 */
process.on('unhandledRejection', (reason) => {
  logUnhandledRejection(app.log, reason);
});

process.on('uncaughtException', (error) => {
  app.log.fatal({ event: 'uncaught_exception', err: error });
  void shutdown('UNCAUGHT_EXCEPTION');
});
