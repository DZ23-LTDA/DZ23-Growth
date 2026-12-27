/**
 * F4-D4: worker fiscal — roda as rotinas de `fiscal-jobs.ts` (a primeira: `reconsulta-fiscal`). Separado da API (mesma
 * imagem), no molde de `finance.main.ts`:
 *
 *   npm --prefix backend run worker:fiscal                       # laço de 60 s
 *   npm --prefix backend run worker:fiscal -- --once             # uma rodada e encerra
 *     --job=<nome> | --company=<id> [--tenant=<id>] | --force | --interval-ms=<ms>
 *
 * Variáveis de ambiente (as mesmas da API):
 *   DATABASE_URL            papel dz23_app: notas (RLS por empresa), trilha e `scheduler_leases`
 *   DATABASE_SCHEDULER_URL  ** obrigatório ** — papel dz23_scheduler: lista das empresas pela função SECURITY DEFINER
 *                           `dz23_private.finance_worker_company_zones()` (só ids e fuso). Com `--tenant` e `--company`
 *                           juntos, a lista não é consultada.
 *
 *   OPEN_NOTAS_BR_CONSUMER_KEY  credencial do DZ23 no emissor próprio, para a rotina `preparar-emissor` (F7-ON-AUTO)
 *   JWT_SECRET_PREVIOUS         só ao trocar o JWT_SECRET: o anterior, para cifrar de novo a chave das contas ligadas pelo DZ23
 *
 * F4-H5: `corpo-envio-vencido` só apaga o corpo cifrado vencido (dz23_app, RLS da empresa); não chama provedor.
 * Só a rotina `emissao-automatica` (F4-H2) emite, e só onde o dono ligou a emissão automática com a confirmação (cada nota
 * grava a autorização permanente); as demais só consultam o provedor que emitiu (roteador da D5, ligado por
 * `useFiscalRecheckProviders`). O log não leva nome, documento, chave de acesso nem valor de cliente.
 */
import { ConfigService } from '../config/config.service.js';
import { sanitizeLogErrorMessage } from '../core/log-error-serializer.js';
import { DatabaseService } from '../database/index.js';
import { useFiscalArchiveProviders } from '../fiscal/archive/archive-pending.job.js';
import { useCorrectionLetterRecheckProviders } from '../fiscal/events/correction-letter-recheck.job.js';
import { useEventSendsProviders } from '../fiscal/events/event-sends.job.js';
import { issuerVaultVersion, postgresPrepareIssuerDeps, usePrepareIssuer } from '../fiscal/issuer-account/index.js';
import { useNumberVoidRecheckProviders } from '../fiscal/events/void-numbers-recheck.job.js';
import { useFiscalRecheckProviders } from '../fiscal/issuance/recheck.job.js';
import { useFiscalAutoIssueRuntime } from '../fiscal/origins/auto-issue.job.js';
import { postgresFiscalAutoIssueRuntime } from '../fiscal/origins/auto-issue.runtime.js';
import { createPostgresFiscalProviderRuntime } from '../fiscal/providers/runtime.js';
import { FiscalWebhookTokens } from '../fiscal/providers/webhook-intake.js';
import { fiscalWebhookTokenKey } from '../fiscal/providers/webhook-token-key.js';
import { useOpenManifestsProviders } from '../fiscal/manifest/open-manifests.job.js';
import {
  createOpenNotasReceivedClient,
  routerManifestSender,
  routerReceivedSource,
  useManifestationSender,
  useReceivedDistributionSource,
} from '../fiscal/received/index.js';
import {
  DrizzleIntegrationAuditRecorder,
  DrizzleIntegrationConnectionRepository,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
} from '../integration-connections/index.js';
import { PostgresSchedulerLeaseStore, SchedulerLeaseCoordinator } from '../scheduling/index.js';
import { postgresFinanceCompanies } from './finance-worker.runtime.js';
import { FISCAL_JOBS, FISCAL_LOOPS } from './fiscal-jobs.js';
import { FiscalWorkerRuntime, parseFiscalWorkerArgs } from './fiscal-worker.runtime.js';
import { createWorkerHeartbeat } from './worker-heartbeat.js';
import { loopRound } from './worker-loop.js';
import { createInFlight } from './worker-stop.js';

import type { FiscalProviderRegistryEnv } from '../fiscal/providers/registry.js';
import type { FinanceWorkerLogger } from './finance-worker.runtime.js';
import type { FiscalWorkerArgs } from './fiscal-worker.runtime.js';

type Level = 'info' | 'warn' | 'error';

function log(level: Level, payload: Record<string, unknown>, message?: string): void {
  process.stdout.write(`${JSON.stringify({ level, time: Date.now(), service: 'dz23-worker-fiscal', ...payload, msg: message ?? '' })}\n`);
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
  }, 'worker fiscal não subiu');
  process.exit(1);
}

let args: FiscalWorkerArgs;
try {
  args = parseFiscalWorkerArgs(process.argv.slice(2));
} catch (error) {
  bootFailed(error);
}

const config = ConfigService.fromEnv();
const database = new DatabaseService(config);
// F4-D5: a reconsulta usa o roteador de provedores (o provedor e o ambiente que emitiram a nota).
const integrationCrypto = new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: 'integration-v1' });
const integrationConnections = new IntegrationConnectionService({
  repository: new DrizzleIntegrationConnectionRepository(database), audit: new DrizzleIntegrationAuditRecorder(database),
  crypto: integrationCrypto, providers: new IntegrationProviderRegistry(),
});
const fiscalProviders = createPostgresFiscalProviderRuntime({ env: config.env as unknown as FiscalProviderRegistryEnv, database, integrationConnections });
useFiscalRecheckProviders(() => fiscalProviders.router);
useFiscalArchiveProviders(() => fiscalProviders.router);
// F4-F1: as recebidas vêm sempre do `open_notas_br` (cliente `/v2/recebidos`); o roteador dá o ambiente e a credencial.
const receivedClient = createOpenNotasReceivedClient(config.env);
useReceivedDistributionSource(() => routerReceivedSource(fiscalProviders.router, receivedClient));
// F4-F2: a ciência automática (só onde a dona ligou, PEND-34) sai pelo mesmo roteador; nenhuma rotina confirma ou desconhece nota.
useManifestationSender(() => routerManifestSender(fiscalProviders.router));
// F4-M3: o encerramento e a inclusão de condutor pendentes saem pelo provedor que emitiu o MDF-e.
useOpenManifestsProviders(() => fiscalProviders.router);
useNumberVoidRecheckProviders(() => fiscalProviders.router);
useCorrectionLetterRecheckProviders(() => fiscalProviders.router);
// F7-FILA-EXTERNA: o cancelamento, a carta, a inutilização e a manifestação que ficaram na fila saem pelo provedor que emitiu ou entregou a nota.
useEventSendsProviders(() => ({ providers: fiscalProviders.router, sender: routerManifestSender(fiscalProviders.router) }));
// F4-H2: a emissão automática emite pelo MESMO roteador (só onde o dono ligou; cada nota grava a autorização permanente).
useFiscalAutoIssueRuntime(async (ctx) => postgresFiscalAutoIssueRuntime(ctx, { config, providers: fiscalProviders.router }));
const explicitScope = args.filter.tenantId !== undefined && args.filter.companyId !== undefined
  ? { tenantId: args.filter.tenantId, companyId: args.filter.companyId }
  : undefined;
// F7-ON-AUTO: a conta de cada empresa no emissor próprio nasce aqui (rotina `preparar-emissor`); `--force` ignora a espera entre tentativas.
// JWT_SECRET_PREVIOUS só existe durante a troca do segredo: a mesma chave é cifrada de novo com o atual.
const previousSecret = config.get('JWT_SECRET_PREVIOUS');
const prepareIssuer = postgresPrepareIssuerDeps({
  env: config.env as unknown as FiscalProviderRegistryEnv & { API_PUBLIC_URL: string; OPEN_NOTAS_BR_CONSUMER_KEY?: string },
  database, crypto: integrationCrypto, force: args.force, queue: args.filter.tenantId === undefined && args.filter.companyId === undefined,
  vault: issuerVaultVersion(config.get('JWT_SECRET'), previousSecret || undefined),
  ...(previousSecret ? { previousCrypto: new IntegrationCredentialCrypto({ secret: previousSecret, keyId: 'integration-v1' }) } : {}),
  tokens: new FiscalWebhookTokens(fiscalWebhookTokenKey(config.get('JWT_SECRET')), fiscalProviders.webhookConnections),
});
usePrepareIssuer(() => prepareIssuer);

// Programa contínuo: o preparo do emissor anda em laço próprio. Uma rodada (`--once`) ou uma rotina pedida pelo nome: um laço só.
const separate = !args.once && args.filter.job === undefined;
const runtimes: Array<{ name: string; overlap: boolean; runtime: FiscalWorkerRuntime }> = [];
try {
  const listCompanies = explicitScope ? async () => [explicitScope] : postgresFinanceCompanies(database.getSchedulerClient());
  const leaseStore = new PostgresSchedulerLeaseStore(database);
  const build = (jobs: typeof FISCAL_JOBS) => new FiscalWorkerRuntime({
    jobs,
    lease: new SchedulerLeaseCoordinator(leaseStore, 10 * 60_000),
    slots: leaseStore,
    database,
    listCompanies,
    logger,
    filter: args.filter,
    force: args.force,
  });
  for (const { name, overlap, jobs } of separate ? FISCAL_LOOPS : [{ name: 'fiscal', overlap: true, jobs: FISCAL_JOBS }]) runtimes.push({ name, overlap, runtime: build(jobs) });
} catch (error) {
  await database.shutdown();
  bootFailed(error);
}

const inFlight = createInFlight();
let stopping = false;
const timers: NodeJS.Timeout[] = [];

async function tick(name: string, runtime: FiscalWorkerRuntime, heartbeat: ReturnType<typeof createWorkerHeartbeat>): Promise<boolean> {
  try {
    const report = await runtime.tick();
    // A fila do emissor traz só quem precisa de algo: uma empresa com problema não diz nada do programa, e já sai no log e no alerta.
    heartbeat.round(name === 'emissor' ? [] : report.ran);
    const failures = report.ran.filter((item) => item.error !== undefined);
    log(failures.length > 0 ? 'warn' : 'info', {
      event: 'fiscal.tick',
      loop: name,
      ran: report.ran.length,
      failures: failures.length,
      skipped: report.skipped.length,
      processed: report.ran.reduce((sum, item) => sum + item.processed, 0),
      itemFailures: report.ran.reduce((sum, item) => sum + item.failed, 0),
      errors: failures.map((item) => ({ job: item.job, companyId: item.companyId, code: item.error })),
    }, 'rodada do worker fiscal concluída');
    return failures.length === 0;
  } catch (error) {
    log('error', {
      event: 'fiscal.tick_failed',
      loop: name,
      code: (error as { code?: string }).code,
      message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)),
    }, 'rodada do worker fiscal falhou');
    return false;
  }
}

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  for (const timer of timers) clearInterval(timer);
  log('info', { event: 'worker.stopping', signal }, 'worker parando');
  // PEND-306: termina a rotina da empresa em curso (sem começar outra) antes de fechar o banco.
  for (const { runtime } of runtimes) runtime.requestStop();
  if (!(await inFlight.drain())) log('warn', { event: 'worker.stop_timeout' }, 'rodada não terminou no prazo');
  await database.shutdown();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

const loops = runtimes.map(({ name, overlap, runtime }) => {
  const heartbeat = createWorkerHeartbeat(name);
  return { overlap, run: () => inFlight.track(tick(name, runtime, heartbeat)) };
});

if (args.once) {
  const ok = await loops[0]!.run();
  await database.shutdown();
  process.exit(ok ? 0 : 1);
}

await Promise.all(loops.map(async (loop) => {
  const round = loopRound(loop, async () => { if (!stopping) await loop.run(); });
  await round();
  if (!stopping) timers.push(setInterval(() => void round(), args.intervalMs));
}));
log('info', { event: 'worker.started', intervalMs: args.intervalMs, jobs: FISCAL_JOBS.map((job) => job.name) }, 'worker fiscal iniciado');
