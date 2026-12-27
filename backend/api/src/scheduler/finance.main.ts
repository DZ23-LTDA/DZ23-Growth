/**
 * F3-F2: worker do financeiro — roda as rotinas de `finance-jobs.ts` (recorrências, Open Finance, DDA,
 * Pix Automático, régua de cobrança). Separado da API (mesma imagem), no molde de
 * `recurring-contracts.main.ts`:
 *
 *   npm --prefix backend run worker:financeiro                       # laço de 60 s
 *   npm --prefix backend run worker:financeiro -- --once             # uma rodada e encerra (e2e)
 *     --job=<nome>                                                   # só essa rotina (nome desconhecido → sai com 1)
 *     --company=<id> [--tenant=<id>]                                 # só essa empresa
 *     --force                                                        # ignora a frequência (o horário mínimo vale)
 *     --interval-ms=<ms>                                             # intervalo do laço (10 000 a 3 600 000)
 *
 * Variáveis de ambiente (as mesmas da API):
 *   DATABASE_URL            papel dz23_app: dados do financeiro (RLS por empresa) e `scheduler_leases`
 *   DATABASE_SCHEDULER_URL  ** obrigatório ** — papel dz23_scheduler: lista das empresas pela função
 *                           SECURITY DEFINER `dz23_private.finance_worker_companies()` (só ids). Com
 *                           `--tenant` e `--company` juntos, a lista não é consultada.
 *
 * Cada (rotina, empresa) roda sob lease (`finance:<rotina>:<inquilino>:<empresa>`) e marca de
 * frequência (`finance-slot:...`): duas instâncias rodam cada uma uma vez só. Erro de uma não para as
 * outras. O log não leva nome, documento nem valor de cliente. Saída: 0 se nada falhou, 1 se falhou.
 */
import { ConfigService } from '../config/config.service.js';
import { sanitizeLogErrorMessage } from '../core/log-error-serializer.js';
import { DatabaseService } from '../database/index.js';
import { postgresFinanceWorkerHealthSink } from '../integrations/health/providers/finance-worker.health.js';
import { PostgresSchedulerLeaseStore, SchedulerLeaseCoordinator } from '../scheduling/index.js';
import { FINANCE_JOBS } from './finance-jobs.js';
import { FinanceWorkerRuntime, parseFinanceWorkerArgs, postgresFinanceCompanies } from './finance-worker.runtime.js';
import { createWorkerHeartbeat } from './worker-heartbeat.js';
import { createInFlight } from './worker-stop.js';

import type { FinanceWorkerArgs, FinanceWorkerLogger } from './finance-worker.runtime.js';

type Level = 'info' | 'warn' | 'error';

function log(level: Level, payload: Record<string, unknown>, message?: string): void {
  process.stdout.write(`${JSON.stringify({ level, time: Date.now(), service: 'dz23-worker-financeiro', ...payload, msg: message ?? '' })}\n`);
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
  }, 'worker do financeiro não subiu');
  process.exit(1);
}

let args: FinanceWorkerArgs;
try {
  args = parseFinanceWorkerArgs(process.argv.slice(2));
} catch (error) {
  bootFailed(error);
}

const config = ConfigService.fromEnv();
const database = new DatabaseService(config);
const explicitScope = args.filter.tenantId !== undefined && args.filter.companyId !== undefined
  ? { tenantId: args.filter.tenantId, companyId: args.filter.companyId }
  : undefined;

let runtime: FinanceWorkerRuntime;
try {
  // Falha fechada: sem o papel do agendador não há lista de empresas (exceto com escopo explícito).
  const listCompanies = explicitScope
    ? async () => [explicitScope]
    : postgresFinanceCompanies(database.getSchedulerClient());
  const leaseStore = new PostgresSchedulerLeaseStore(database);
  runtime = new FinanceWorkerRuntime({
    jobs: FINANCE_JOBS,
    lease: new SchedulerLeaseCoordinator(leaseStore, 10 * 60_000),
    slots: leaseStore,
    database,
    listCompanies,
    logger,
    filter: args.filter,
    force: args.force,
    // F3-F1: a saúde de cada (rotina, empresa) vai ao banco (dz23_scheduler) para o cartão "rotinas".
    onHealth: postgresFinanceWorkerHealthSink(database.getSchedulerClient()),
  });
} catch (error) {
  await database.shutdown();
  bootFailed(error);
}

const heartbeat = createWorkerHeartbeat('financeiro');
const inFlight = createInFlight();
let stopping = false;
const loop: { timer?: NodeJS.Timeout } = {};

async function tick(): Promise<boolean> {
  if (FINANCE_JOBS.length === 0) {
    log('info', { event: 'financeiro.tick', jobs: 0 }, 'nenhuma rotina do financeiro registrada');
    return true;
  }
  try {
    const report = await runtime.tick();
    heartbeat.round(report.ran);
    const failures = report.ran.filter((item) => item.error !== undefined);
    log(failures.length > 0 ? 'warn' : 'info', {
      event: 'financeiro.tick',
      ran: report.ran.length,
      failures: failures.length,
      skipped: report.skipped.length,
      processed: report.ran.reduce((sum, item) => sum + item.processed, 0),
      itemFailures: report.ran.reduce((sum, item) => sum + item.failed, 0),
      errors: failures.map((item) => ({ job: item.job, companyId: item.companyId, code: item.error })),
    }, 'rodada do worker do financeiro concluída');
    return failures.length === 0;
  } catch (error) {
    log('error', {
      event: 'financeiro.tick_failed',
      code: (error as { code?: string }).code,
      message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)),
    }, 'rodada do worker do financeiro falhou');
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

await inFlight.track(tick());
loop.timer = setInterval(() => { if (!stopping) void inFlight.track(tick()); }, args.intervalMs);
log('info', { event: 'worker.started', intervalMs: args.intervalMs, jobs: FINANCE_JOBS.map((job) => job.name) }, 'worker do financeiro iniciado');
