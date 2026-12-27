/**
 * F6-D2: worker de relatórios — roda as rotinas de `reports-jobs.ts` (exportações em segundo plano e limpeza das vencidas;
 * depois, o envio agendado da E1 e a conferência da H1). Separado da API (mesma imagem), no molde de `operations.main.ts`:
 *
 *   npm --prefix backend run worker:relatorios                       # laço de 60 s
 *   npm --prefix backend run worker:relatorios -- --once             # uma rodada e encerra (saída 0 sem falha, 1 com falha)
 *     --job=<nome> | --company=<id> [--tenant=<id>] | --force | --interval-ms=<ms>
 *   ex.: npm --prefix backend run worker:relatorios -- --once --job=exportacoes-pendentes
 *
 * Variáveis de ambiente (as mesmas da API):
 *   DATABASE_URL            papel dz23_app: report_exports, leitura dos relatórios (RLS por empresa), trilha e `scheduler_leases`
 *   DATABASE_SCHEDULER_URL  ** obrigatório ** — papel dz23_scheduler: lista das empresas (só ids e fuso) pela função
 *                           SECURITY DEFINER `dz23_private.finance_worker_company_zones()` (a da F3, reaproveitada; nenhuma
 *                           função nova) e a saúde de cada (rotina, empresa) pela `dz23_private.f3_record_finance_worker_health`
 *                           (cartão "rotinas-relatorios"). Com `--tenant` e `--company` juntos, a lista não é consultada.
 *   STORAGE_* / MINIO_*     armazenamento do DZ23 (S3/MinIO), onde ficam os arquivos exportados.
 *
 * Cada (rotina, empresa) roda sob lease e marca de frequência: duas instâncias geram cada pedido uma vez só (além do
 * `FOR UPDATE SKIP LOCKED` no próprio pedido). A rotina só enxerga UMA empresa por vez (RLS). O log não leva nome, valor,
 * filtro nem nome de arquivo: só códigos, contagens e ids de empresa.
 */
import { ConfigService } from '../config/config.service.js';
import { sanitizeLogErrorMessage } from '../core/log-error-serializer.js';
import { DatabaseService } from '../database/index.js';
import { postgresFinanceWorkerHealthSink } from '../integrations/health/providers/finance-worker.health.js';
import { PostgresSchedulerLeaseStore, SchedulerLeaseCoordinator } from '../scheduling/index.js';
import { postgresFinanceCompanies } from './finance-worker.runtime.js';
import { nonOverlappingTick } from './operations-worker.runtime.js';
import { REPORTS_JOBS } from './reports-jobs.js';
import { ReportsWorkerRuntime, parseReportsWorkerArgs } from './reports-worker.runtime.js';
import { createWorkerHeartbeat } from './worker-heartbeat.js';
import { createInFlight } from './worker-stop.js';

import type { FinanceWorkerLogger } from './finance-worker.runtime.js';
import type { ReportsWorkerArgs } from './reports-worker.runtime.js';

type Level = 'info' | 'warn' | 'error';

function log(level: Level, payload: Record<string, unknown>, message?: string): void {
  process.stdout.write(`${JSON.stringify({ level, time: Date.now(), service: 'dz23-worker-relatorios', ...payload, msg: message ?? '' })}\n`);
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
  }, 'worker de relatórios não subiu');
  process.exit(1);
}

let args: ReportsWorkerArgs;
try {
  args = parseReportsWorkerArgs(process.argv.slice(2));
} catch (error) {
  bootFailed(error);
}

const config = ConfigService.fromEnv();
const database = new DatabaseService(config);
const explicitScope = args.filter.tenantId !== undefined && args.filter.companyId !== undefined
  ? { tenantId: args.filter.tenantId, companyId: args.filter.companyId }
  : undefined;

let runtime: ReportsWorkerRuntime;
try {
  // Falha fechada: sem o papel do agendador não há lista de empresas (exceto com escopo explícito).
  const listCompanies = explicitScope ? async () => [explicitScope] : postgresFinanceCompanies(database.getSchedulerClient());
  const leaseStore = new PostgresSchedulerLeaseStore(database);
  runtime = new ReportsWorkerRuntime({
    jobs: REPORTS_JOBS,
    lease: new SchedulerLeaseCoordinator(leaseStore, 10 * 60_000),
    slots: leaseStore,
    database,
    listCompanies,
    logger,
    filter: args.filter,
    force: args.force,
    onHealth: postgresFinanceWorkerHealthSink(database.getSchedulerClient()),
  });
} catch (error) {
  await database.shutdown();
  bootFailed(error);
}

const heartbeat = createWorkerHeartbeat('relatorios');
const inFlight = createInFlight();
let stopping = false;
const loop: { timer?: NodeJS.Timeout } = {};

async function tick(): Promise<boolean> {
  try {
    const report = await runtime.tick();
    heartbeat.round(report.ran);
    const failures = report.ran.filter((item) => item.error !== undefined);
    log(failures.length > 0 ? 'warn' : 'info', {
      event: 'relatorios.tick',
      ran: report.ran.length,
      failures: failures.length,
      skipped: report.skipped.length,
      processed: report.ran.reduce((sum, item) => sum + item.processed, 0),
      itemFailures: report.ran.reduce((sum, item) => sum + item.failed, 0),
      errors: failures.map((item) => ({ job: item.job, companyId: item.companyId, code: item.error })),
    }, 'rodada do worker de relatórios concluída');
    return failures.length === 0;
  } catch (error) {
    log('error', {
      event: 'relatorios.tick_failed',
      code: (error as { code?: string }).code,
      message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)),
    }, 'rodada do worker de relatórios falhou');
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

// Rodada mais longa que o intervalo não abre outra em paralelo (a do intervalo é pulada; o aviso sai uma vez por rodada longa).
const guardedTick = nonOverlappingTick(tick, {
  onFirstSkip: () => log('warn', { event: 'relatorios.tick_skipped', reason: 'em_andamento' }, 'rodada anterior ainda em andamento; as próximas são puladas até ela terminar'),
});
await inFlight.track(guardedTick());
loop.timer = setInterval(() => {
  if (stopping) return;
  void inFlight.track(guardedTick());
}, args.intervalMs);
log('info', { event: 'worker.started', intervalMs: args.intervalMs, jobs: REPORTS_JOBS.map((job) => job.name) }, 'worker de relatórios iniciado');
