/**
 * F7-B5: motor do processo `integrations`. Dois laços independentes:
 *   - rotinas por empresa (`integrations-jobs.ts`), com o runtime de operações da F5: lease, frequência, saúde;
 *   - webhooks de saída (`WebhookLoop`), a cada 5 segundos, só nas empresas com destino. A vez de cada entrega é uma linha do Postgres, então
 *     podem rodar quantos processos forem precisos.
 */
import { AccessService } from '../access-control/access.service.js';
import { DatabaseAccessRepository } from '../access-control/access.repository.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../audit-trail/index.js';
import { BillingRepositoryFactory, BillingService, InMemoryBillingRepository, createBillingPlansFromEnv } from '../billing/index.js';
import { ConfigService } from '../config/config.service.js';
import { sanitizeLogErrorMessage } from '../core/log-error-serializer.js';
import { DatabaseService } from '../database/index.js';
import { IntegrationCredentialCrypto } from '../integration-connections/index.js';
import { PostgresWebhookDeliveryRepository, WEBHOOK_CREDENTIAL_KEY_ID, WebhookDispatcher, postgresWebhookCompanies } from '../integration-events/index.js';
import { postgresFinanceWorkerHealthSink } from '../integrations/health/providers/finance-worker.health.js';
import { postgresRequesterAccess } from '../reports/export/export-jobs.js';
import { postgresReportExportBackend } from '../reports/export/export.repository.js';
import { PostgresSchedulerLeaseStore, SchedulerLeaseCoordinator } from '../scheduling/index.js';
import { postgresFinanceCompanies } from './finance-worker.runtime.js';
import { INTEGRATIONS_JOBS, webhookRetentionDays } from './integrations-jobs.js';
import { OperationsWorkerRuntime, createOperationsWorkerHealthEntry, nonOverlappingTick, parseOperationsWorkerArgs, workerAuditRequest } from './operations-worker.runtime.js';
import { createWorkerHeartbeat } from './worker-heartbeat.js';

import type { WebhookScope, WebhookSender } from '../integration-events/index.js';
import type { FinanceWorkerLogger } from './finance-worker.runtime.js';
import type { OperationsWorkerArgs } from './operations-worker.runtime.js';

export const WEBHOOK_LOOP_MS = 5_000;
const STOP_LIMIT_MS = 40_000;
/** Empresas lidas ao mesmo tempo no laço (cada uma usa uma conexão por vez). */
const COMPANIES_AT_ONCE = 4;

const codeOf = (error: unknown, fallback: string): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : fallback;
};

export class WebhookLoop {
  constructor(private readonly deps: { dispatcher: Pick<WebhookDispatcher, 'runCompany'>; listCompanies(): Promise<WebhookScope[]>; logger: FinanceWorkerLogger }) {}

  /** Uma passada por todas as empresas; o erro de uma não para as outras. Não espera os envios. */
  async tick(): Promise<{ companies: number; failures: number }> {
    const companies = await this.deps.listCompanies();
    const queue = [...companies];
    let failures = 0;
    await Promise.all(Array.from({ length: Math.min(COMPANIES_AT_ONCE, queue.length) }, async () => {
      for (let scope = queue.shift(); scope; scope = queue.shift()) {
        try {
          await this.deps.dispatcher.runCompany(scope);
        } catch (error) {
          failures += 1;
          this.deps.logger.error({ event: 'webhook.company_failed', companyId: scope.companyId, code: codeOf(error, 'WEBHOOK_ROUND_FAILED') }, 'webhooks da empresa: rodada falhou');
        }
      }
    }));
    return { companies: companies.length, failures };
  }
}

/** Montagem de produção. `send` (servidor local) e `now` (relógio do processo) só são trocados pelo teste. */
export function createWebhookDispatcher(config: ConfigService, database: DatabaseService, logger: FinanceWorkerLogger, options: { send?: WebhookSender; now?: () => Date } = {}): WebhookDispatcher {
  const requesterAccess = postgresRequesterAccess(postgresReportExportBackend(database), new AccessService(new DatabaseAccessRepository(database)));
  const billing = new BillingService(new BillingRepositoryFactory(config, database, { fallbackRepository: new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) }) }));
  return new WebhookDispatcher({
    repository: new PostgresWebhookDeliveryRepository({
      database, auditRequest: workerAuditRequest('worker:webhooks'),
      audit: new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV }),
    }),
    crypto: new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: WEBHOOK_CREDENTIAL_KEY_ID }),
    access: async (scope, userId) => (await requesterAccess(scope, userId))?.access ?? null,
    enabled: (scope) => billing.features.hasFeature({ tenantId: scope.tenantId, companyId: scope.companyId, featureKey: 'api.public' }),
    logger,
    ...(options.send ? { send: options.send } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

/** Cartão de saúde das rotinas deste processo (junção em `integrations/health/index.ts`). */
export const integrationsWorkerHealthEntry: ReturnType<typeof createOperationsWorkerHealthEntry> = (deps) => ({
  ...createOperationsWorkerHealthEntry(() => INTEGRATIONS_JOBS.map((job) => job.name))(deps),
  id: 'rotinas-integracoes', name: 'Rotinas automáticas de lojas e webhooks',
  nextAction: (mode, health) => (mode === 'desligado' || health?.status === 'ok' ? null : health?.status === 'degradado'
    ? 'Uma rotina de lojas ou webhooks está falhando seguidas vezes nesta empresa; avise o suporte do DZ23.'
    : 'Confira se o processo de integrações está rodando (npm run worker:integracoes).'),
});

type Level = 'info' | 'warn' | 'error';
const write = (level: Level, payload: Record<string, unknown>, message?: string): void => {
  process.stdout.write(`${JSON.stringify({ level, time: Date.now(), service: 'dz23-worker-integracoes', ...payload, msg: message ?? '' })}\n`);
};
const logger: FinanceWorkerLogger = {
  info: (payload, message) => write('info', payload, message), warn: (payload, message) => write('warn', payload, message), error: (payload, message) => write('error', payload, message),
};

/** Sobe o processo inteiro (ou uma rodada, com `--once`) e devolve o código de saída quando ele termina. */
export async function runIntegrationsWorker(argv: readonly string[], options: { send?: WebhookSender; webhookLoopMs?: number } = {}): Promise<number> {
  let database: DatabaseService | undefined;
  let args: OperationsWorkerArgs;
  let jobs: OperationsWorkerRuntime;
  let webhooks: WebhookLoop;
  let dispatcher: WebhookDispatcher;
  try {
    args = parseOperationsWorkerArgs(argv);
    const config = ConfigService.fromEnv();
    webhookRetentionDays(config.env);
    database = new DatabaseService(config);
    const { tenantId, companyId } = args.filter;
    const only = tenantId !== undefined && companyId !== undefined ? async () => [{ tenantId, companyId }] : undefined;
    const store = new PostgresSchedulerLeaseStore(database);
    jobs = new OperationsWorkerRuntime({
      jobs: INTEGRATIONS_JOBS, lease: new SchedulerLeaseCoordinator(store, 10 * 60_000), slots: store, database, logger, filter: args.filter, force: args.force,
      // Falha fechada: sem o papel do agendador não há lista de empresas (exceto com escopo explícito).
      listCompanies: only ?? postgresFinanceCompanies(database.getSchedulerClient()), onHealth: postgresFinanceWorkerHealthSink(database.getSchedulerClient()),
    });
    dispatcher = createWebhookDispatcher(config, database, logger, options);
    webhooks = new WebhookLoop({ dispatcher, listCompanies: only ?? postgresWebhookCompanies(database.getSchedulerClient()), logger });
  } catch (error) {
    write('error', { event: 'worker.boot_failed', code: codeOf(error, 'WORKER_BOOT_FAILED'), message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)) }, 'worker de integrações não subiu');
    await database?.shutdown();
    return 1;
  }

  const guarded = (event: string, work: () => Promise<number>) => async (): Promise<boolean> => {
    try {
      return (await work()) === 0;
    } catch (error) {
      write('error', { event, code: codeOf(error, 'WORKER_TICK_FAILED'), message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)) }, 'rodada do worker de integrações falhou');
      return false;
    }
  };
  const jobsHeartbeat = createWorkerHeartbeat('integracoes-rotinas');
  const webhooksHeartbeat = createWorkerHeartbeat('integracoes-webhooks');
  const jobsTick = guarded('integracoes.tick_failed', async () => {
    const report = await jobs.tick();
    jobsHeartbeat.round(report.ran);
    const failures = report.ran.filter((item) => item.error !== undefined);
    write(failures.length > 0 ? 'warn' : 'info', { event: 'integracoes.tick', ran: report.ran.length, failures: failures.length, skipped: report.skipped.length,
      errors: failures.map((item) => ({ job: item.job, companyId: item.companyId, code: item.error })) }, 'rodada das rotinas de integração concluída');
    return failures.length;
  });
  // Só as falhas entram no log: a passada é a cada 5 segundos.
  const webhooksTick = guarded('webhook.tick_failed', async () => {
    const { companies, failures } = await webhooks.tick();
    webhooksHeartbeat.round([{ job: 'webhooks', ...(failures > 0 && failures >= companies ? { error: true } : {}) }]);
    return failures;
  });

  if (args.once) {
    const results = [args.filter.job === undefined ? await webhooksTick() : true, await jobsTick()];
    await dispatcher.settled();
    await database.shutdown();
    return results.every(Boolean) ? 0 : 1;
  }

  const stopped = new Promise<string>((resolve) => {
    process.once('SIGTERM', () => resolve('SIGTERM'));
    process.once('SIGINT', () => resolve('SIGINT'));
  });
  const guardedJobs = nonOverlappingTick(jobsTick, { onFirstSkip: () => write('warn', { event: 'integracoes.tick_skipped', reason: 'em_andamento' }, 'rodada anterior ainda em andamento') });
  const guardedWebhooks = nonOverlappingTick(webhooksTick);
  const running = new Set<Promise<unknown>>();
  const start = (work: () => Promise<unknown>) => {
    const current = work().finally(() => running.delete(current));
    running.add(current);
  };
  start(guardedJobs);
  start(guardedWebhooks);
  const timers = [setInterval(() => start(guardedJobs), args.intervalMs), setInterval(() => start(guardedWebhooks), options.webhookLoopMs ?? WEBHOOK_LOOP_MS)];
  write('info', { event: 'worker.started', intervalMs: args.intervalMs, webhookLoopMs: options.webhookLoopMs ?? WEBHOOK_LOOP_MS, jobs: INTEGRATIONS_JOBS.map((job) => job.name) }, 'worker de integrações iniciado');
  const signal = await stopped;
  timers.forEach(clearInterval);
  write('info', { event: 'worker.stopping', signal }, 'worker parando: termina os envios em andamento');
  // Envios e rodadas terminam antes de o banco fechar. O limite cabe na tolerância de parada do contêiner (45 s); o que passar dele volta pela vez vencida.
  let limit: NodeJS.Timeout | undefined;
  await Promise.race([Promise.allSettled([dispatcher.stop(), ...running]), new Promise((resolve) => { limit = setTimeout(resolve, STOP_LIMIT_MS); })]);
  clearTimeout(limit);
  await database.shutdown();
  return 0;
}
