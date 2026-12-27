/**
 * F5-B3: worker de operações — roda as rotinas de `operations-jobs.ts` (alertas de validade, conferência do estoque,
 * reconsulta da maquininha, limpeza de fotos sem anexo da OS). Separado da API (mesma imagem), no molde de `fiscal.main.ts`:
 *
 *   npm --prefix backend run worker:operacoes                       # laço de 60 s
 *   npm --prefix backend run worker:operacoes -- --once             # uma rodada e encerra (saída 0 sem falha, 1 com falha)
 *     --job=<nome> | --company=<id> [--tenant=<id>] | --force | --interval-ms=<ms>
 *   ex.: npm --prefix backend run worker:operacoes -- --once --job=alertas-validade
 *
 * Variáveis de ambiente (as mesmas da API):
 *   DATABASE_URL            papel dz23_app: estoque, OS, cobranças no cartão (RLS por empresa), trilha e `scheduler_leases`
 *   DATABASE_SCHEDULER_URL  ** obrigatório ** — papel dz23_scheduler: lista das empresas (só ids e fuso) pela função
 *                           SECURITY DEFINER `dz23_private.finance_worker_company_zones()` e a saúde de cada (rotina, empresa)
 *                           pela `dz23_private.f3_record_finance_worker_health` (cartão "rotinas-operacoes"). Com `--tenant` e
 *                           `--company` juntos, a lista não é consultada.
 *   STORAGE_*               armazenamento do DZ23 (S3/MinIO) para a `limpeza-fotos-os` (as mesmas variáveis da API).
 *   TEF_PROVIDER, TEF_SIMULATOR_URL   a `reconsulta-tef` (sem provedor: não faz nada).
 *
 * Cada (rotina, empresa) roda sob lease (`finance:<rotina>:<inquilino>:<empresa>`) e marca de frequência
 * (`finance-slot:...`): duas instâncias rodam cada uma uma vez só. Erro de uma não para as outras; falha de saúde
 * (`FinanceJobDegradedError`) mantém a marca (sem laço apertado). O log não leva nome, documento, valor nem nome de arquivo.
 */
import { ConfigService } from '../config/config.service.js';
import { sanitizeLogErrorMessage } from '../core/log-error-serializer.js';
import { DatabaseService } from '../database/index.js';
import { postgresFinanceWorkerHealthSink } from '../integrations/health/providers/finance-worker.health.js';
import { PostgresSchedulerLeaseStore, SchedulerLeaseCoordinator } from '../scheduling/index.js';
import { postgresFinanceCompanies } from './finance-worker.runtime.js';
import { OPERATIONS_JOBS } from './operations-jobs.js';
import { OperationsWorkerRuntime, nonOverlappingTick, parseOperationsWorkerArgs } from './operations-worker.runtime.js';
import { createWorkerHeartbeat } from './worker-heartbeat.js';
import { createInFlight } from './worker-stop.js';

import type { FinanceWorkerLogger } from './finance-worker.runtime.js';
import type { OperationsWorkerArgs } from './operations-worker.runtime.js';

type Level = 'info' | 'warn' | 'error';

function log(level: Level, payload: Record<string, unknown>, message?: string): void {
  process.stdout.write(`${JSON.stringify({ level, time: Date.now(), service: 'dz23-worker-operacoes', ...payload, msg: message ?? '' })}\n`);
}

const logger: FinanceWorkerLogger = {
  info: (payload, message) => log('info', payload, message),
  warn: (payload, message) => log('warn', payload, message),
  error: (payload, message) => log('error', payload, message),
};

function bootFailed(error: unknown): never {
  log('error', {
    event: 'worker.boot_failed',
    code: (error as { code?: string }).code,
    message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)),
  }, 'worker de operações não subiu');
  process.exit(1);
}

let args: OperationsWorkerArgs;
try {
  args = parseOperationsWorkerArgs(process.argv.slice(2));
} catch (error) {
  bootFailed(error);
}

const config = ConfigService.fromEnv();
const database = new DatabaseService(config);
const explicitScope = args.filter.tenantId !== undefined && args.filter.companyId !== undefined
  ? { tenantId: args.filter.tenantId, companyId: args.filter.companyId }
  : undefined;

let runtime: OperationsWorkerRuntime;
try {
  // Falha fechada: sem o papel do agendador não há lista de empresas (exceto com escopo explícito).
  const listCompanies = explicitScope ? async () => [explicitScope] : postgresFinanceCompanies(database.getSchedulerClient());
  const leaseStore = new PostgresSchedulerLeaseStore(database);
  runtime = new OperationsWorkerRuntime({
    jobs: OPERATIONS_JOBS,
    lease: new SchedulerLeaseCoordinator(leaseStore, 10 * 60_000),
    slots: leaseStore,
    database,
    listCompanies,
    logger,
    filter: args.filter,
    force: args.force,
    // A saúde de cada (rotina, empresa) vai ao banco (dz23_scheduler) para o cartão "rotinas-operacoes".
    onHealth: postgresFinanceWorkerHealthSink(database.getSchedulerClient()),
  });
} catch (error) {
  await database.shutdown();
  bootFailed(error);
}

const heartbeat = createWorkerHeartbeat('operacoes');
const inFlight = createInFlight();
let stopping = false;
const loop: { timer?: NodeJS.Timeout } = {};

async function tick(): Promise<boolean> {
  try {
    const report = await runtime.tick();
    heartbeat.round(report.ran);
    const failures = report.ran.filter((item) => item.error !== undefined);
    log(failures.length > 0 ? 'warn' : 'info', {
      event: 'operacoes.tick',
      ran: report.ran.length,
      failures: failures.length,
      skipped: report.skipped.length,
      processed: report.ran.reduce((sum, item) => sum + item.processed, 0),
      itemFailures: report.ran.reduce((sum, item) => sum + item.failed, 0),
      errors: failures.map((item) => ({ job: item.job, companyId: item.companyId, code: item.error })),
    }, 'rodada do worker de operações concluída');
    return failures.length === 0;
  } catch (error) {
    log('error', {
      event: 'operacoes.tick_failed',
      code: (error as { code?: string }).code,
      message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)),
    }, 'rodada do worker de operações falhou');
    return false;
  }
}

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  if (loop.timer) clearInterval(loop.timer);
  log('info', { event: 'worker.stopping', signal }, 'worker parando');
  // PEND-306: termina a rotina da empresa em curso (sem começar outra) antes de fechar o banco.
  runtime.requestStop();
  if (!(await inFlight.drain())) log('warn', { event: 'worker.stop_timeout' }, 'rodada não terminou no prazo');
  await database.shutdown();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

if (args.once) {
  const ok = await inFlight.track(tick());
  await database.shutdown();
  process.exit(ok ? 0 : 1);
}

// FIX-F5-O3 (B6): rodada mais longa que o intervalo não abre outra em paralelo (a do intervalo é pulada). FIX-F5-O3b (B3): o
// `tick_skipped` sai UMA vez por rodada longa (na primeira pulada), não a cada intervalo.
const guardedTick = nonOverlappingTick(tick, {
  onFirstSkip: () => log('warn', { event: 'operacoes.tick_skipped', reason: 'em_andamento' }, 'rodada anterior ainda em andamento; as próximas são puladas até ela terminar'),
});
await inFlight.track(guardedTick());
loop.timer = setInterval(() => {
  if (stopping) return;
  void inFlight.track(guardedTick());
}, args.intervalMs);
log('info', { event: 'worker.started', intervalMs: args.intervalMs, jobs: OPERATIONS_JOBS.map((job) => job.name) }, 'worker de operações iniciado');
