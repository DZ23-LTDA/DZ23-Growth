/**
 * Entry point do worker do outbox de e-mail do fluxo de contas.
 *
 * Roda **separado** da API: um processo, um container. A API enfileira; este
 * worker entrega. É o que faltava em produção (2026-11-09): a API respondia
 * "accepted" e a entrega morria, porque não havia quem lesse a fila.
 *
 * Variáveis de ambiente (as mesmas da API, mais as do worker):
 *   DATABASE_URL                 banco da aplicação
 *   DATABASE_SCHEDULER_URL       ** obrigatório ** -- papel `dz23_scheduler`,
 *                                que tem SELECT/UPDATE no outbox
 *   RESEND_API_KEY               provedor de e-mail
 *   SMTP_FROM                    remetente
 *   APP_PUBLIC_URL               base do link do reset
 *   OUTBOX_WORKER_INTERVAL_MS    intervalo entre rodadas (padrão 15000)
 *   OUTBOX_WORKER_BATCH_SIZE     linhas por rodada (padrão 10)
 *   OUTBOX_WORKER_LEASE_MS       validade do lease (padrão 60000)
 *   OUTBOX_WORKER_MAX_ATTEMPTS   tentativas antes de falhar (padrão 5)
 *   OUTBOX_WORKER_HEALTH_PORT    porta do healthcheck (padrão 3334)
 *   OUTBOX_WORKER_ONCE           "1" roda uma vez e sai (para teste/CLI)
 */
import { createServer } from 'node:http';

import { AccountFlowRepositoryFactory, ResendPasswordResetEmailDispatcher } from '../auth/index.js';
import { UserRepositoryFactory, UsersService } from '../users/index.js';
import { ConfigService } from '../config/config.service.js';
import { sanitizeLogErrorMessage } from '../core/log-error-serializer.js';
import { DatabaseService } from '../database/index.js';
import { DrizzleUserPersistenceClient } from '../users/repositories/user.database-client.js';
import { DrizzleAccountFlowPersistenceClient } from '../auth/account-flows/account-flow.database-client.js';
import { OutboxPasswordResetTokenIssuer } from '../auth/account-flows/password-reset-outbox.token-issuer.js';
import { PasswordResetOutboxWorker } from '../auth/account-flows/password-reset-outbox.worker.js';
import { createInFlight } from './worker-stop.js';

import type { OutboxLogger } from '../auth/account-flows/password-reset-outbox.worker.js';

/** Logger JSON de uma linha, no mesmo formato do pino da API, sem PII. */
function createLogger(level: 'info' | 'warn' | 'error') {
  return (payload: Record<string, unknown>, message?: string): void => {
    process.stdout.write(
      `${JSON.stringify({
        level,
        time: Date.now(),
        service: 'dz23-outbox-worker',
        ...payload,
        ...(message ? { msg: message } : {}),
      })}\n`,
    );
  };
}

const logger: OutboxLogger = {
  info: createLogger('info'),
  warn: createLogger('warn'),
  error: createLogger('error'),
};

const config = ConfigService.fromEnv();
const database = new DatabaseService(config);
const schedulerClient = database.getSchedulerClient();
const intervalMs = config.get('OUTBOX_WORKER_INTERVAL_MS');
const healthPort = config.get('OUTBOX_WORKER_HEALTH_PORT');
const runOnce = config.get('OUTBOX_WORKER_ONCE');

const users = new UsersService(new UserRepositoryFactory(config, database, {
  persistenceClient: new DrizzleUserPersistenceClient(database, schedulerClient),
}));
const accountFlows = new AccountFlowRepositoryFactory(config, database, {
  // The scheduler owns the outbox lease, while the app role owns the existing
  // password-token RLS policies guarded by the transaction-local scope GUCs.
  persistenceClient: new DrizzleAccountFlowPersistenceClient(database, database.getClient()),
});
const dispatcher = new ResendPasswordResetEmailDispatcher(config);

const issuer = new OutboxPasswordResetTokenIssuer({
  findUserByEmail: async (email) => {
    const user = await users.getUserByEmail(email);
    return user ? { id: user.id, email: user.email } : undefined;
  },
  repository: (await accountFlows.create()).repository,
  ttlMs: 30 * 60_000,
  maxAttempts: 5,
});

const worker = new PasswordResetOutboxWorker(schedulerClient, dispatcher, issuer, logger, {
  batchSize: config.get('OUTBOX_WORKER_BATCH_SIZE'),
  leaseMs: config.get('OUTBOX_WORKER_LEASE_MS'),
  maxAttempts: config.get('OUTBOX_WORKER_MAX_ATTEMPTS'),
});

const inFlight = createInFlight();
let stopping = false;
let timer: NodeJS.Timeout | undefined;

async function tick(): Promise<void> {
  if (stopping) {
    return;
  }

  try {
    await worker.reclaimExpiredLeases();
    const result = await worker.runOnce();
    if (result.claimed > 0) {
      logger.info({ event: 'outbox.tick', ...result }, 'outbox tick done');
    }
  } catch (error) {
    // O erro do worker não vaza e-mail nem token: só a mensagem e o código.
    logger.error(
      {
        event: 'outbox.tick_failed',
        message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)),
        code: (error as { code?: string }).code,
      },
      'outbox tick failed',
    );
  }
}

async function healthResponse(): Promise<{ status: number; body: unknown }> {
  try {
    const health = await worker.health();
    return { status: health.ok ? 200 : 503, body: health };
  } catch (error) {
    return {
      status: 503,
      body: {
        ok: false,
        reason: 'OUTBOX_UNREADABLE',
        message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)),
      },
    };
  }
}

const server = createServer((request, response) => {
  void (async () => {
    if (request.url === '/health' || request.url === '/healthz') {
      const health = await healthResponse();
      response.writeHead(health.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(health.body));
      return;
    }

    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not_found' }));
  })();
});

async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  logger.info({ event: 'worker.stopping', signal }, 'worker stopping');

  if (timer) {
    clearInterval(timer);
  }

  await new Promise<void>((resolve) => server.close(() => resolve()));
  // PEND-306: o envio em curso termina e grava o resultado antes de o banco fechar.
  if (!(await inFlight.drain())) logger.warn({ event: 'worker.stop_timeout' }, 'tick did not finish in time');
  await database.shutdown();
  logger.info({ event: 'worker.stopped' }, 'worker stopped');
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

async function main(): Promise<void> {
  if (runOnce) {
    const result = await worker.runOnce();
    logger.info({ event: 'outbox.one_shot', ...result }, 'one shot done');
    await database.shutdown();
    process.exit(result.failed > 0 ? 1 : 0);
  }

  server.listen(healthPort, '0.0.0.0', () => {
    logger.info({ event: 'health.listening', port: healthPort }, 'health endpoint ready');
  });

  // Primeira rodada imediata: não espera o intervalo para drenar fila parada.
  await inFlight.track(tick());
  timer = setInterval(() => void inFlight.track(tick()), intervalMs);

  logger.info({ event: 'worker.started', intervalMs }, 'worker started');
}

main().catch((error: unknown) => {
  logger.error(
    {
      event: 'worker.boot_failed',
      message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)),
      code: (error as { code?: string }).code,
    },
    'worker failed to boot',
  );
  process.exit(1);
});
