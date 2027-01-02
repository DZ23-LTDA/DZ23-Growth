/**
 * F2-D4: worker do gerador de cobranças recorrentes e reajuste dos contratos.
 *
 * Roda separado da API (mesma imagem), no molde de `password-reset-outbox.main.ts`:
 *
 *   npm --prefix backend run worker:contratos                 # roda a cada hora
 *   npm --prefix backend run worker:contratos -- --once       # uma rodada e encerra (e2e)
 *     --tenant=<id> [--company=<id>]                          # só esse inquilino/empresa
 *     --interval-ms=<ms>                                      # intervalo do laço (padrão 3 600 000)
 *
 * Variáveis de ambiente (as mesmas da API):
 *   DATABASE_URL            papel dz23_app: contratos, vendas, recebíveis, trilha (RLS por empresa)
 *   DATABASE_SCHEDULER_URL  ** obrigatório ** — papel dz23_scheduler: lista das empresas com cobrança
 *                           (função SECURITY DEFINER, só ids) e cache dos índices (index_rates)
 *   INDEX_RATES_PROVIDER / BCB_SGS_BASE_URL   índices de reajuste (D2)
 *
 *   STRIPE_SECRET_KEY       confere na Stripe os pagamentos da assinatura do DZ23 cujo aviso não chegou; sem ela, não confere
 *
 * Cada empresa roda sob lease (`scheduler_leases`, chave recurring-billing:<inquilino>:<empresa>):
 * duas instâncias não processam a mesma empresa ao mesmo tempo; e, mesmo que processassem, o banco
 * garante uma cobrança por competência. O log não leva nome, documento nem valor de cliente.
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../audit-trail/index.js';
import { workerGenerationGate, workerPaymentCheck } from '../billing/index.js';
import { ConfigService } from '../config/config.service.js';
import { sanitizeLogErrorMessage } from '../core/log-error-serializer.js';
import { DatabaseService } from '../database/index.js';
import { startProductionGates } from '../fiscal/homologation-replies.js';
import { cnpjNatureLookup, postgresBuyerNature } from '../fiscal/origins/buyer-nature.js';
import { liveSaleEmitter } from '../fiscal/origins/sale-emitter.js';
import { createPostgresFiscalProviderRuntime } from '../fiscal/providers/runtime.js';
import {
  DrizzleIntegrationAuditRecorder,
  DrizzleIntegrationConnectionRepository,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
} from '../integration-connections/index.js';
import { IndexRatesService, SchedulerIndexRatesStore, createIndexRateProvider } from '../integrations/index-rates/index.js';
import { postgresRecurringBillingJob } from '../recurring-contracts/billing.job.js';
import { postgresContractSales } from '../recurring-contracts/contract-charges.js';

import type { FastifyRequest } from 'fastify';
import type { FiscalProviderRegistryEnv } from '../fiscal/providers/registry.js';

type Level = 'info' | 'warn' | 'error';

function log(level: Level, payload: Record<string, unknown>, message: string): void {
  process.stdout.write(`${JSON.stringify({ level, time: Date.now(), service: 'dz23-worker-contratos', ...payload, msg: message })}\n`);
}

function argument(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = process.argv.slice(2).find((value) => value.startsWith(prefix));
  return found === undefined ? undefined : found.slice(prefix.length).trim() || undefined;
}

const once = process.argv.slice(2).includes('--once');
const tenantId = argument('tenant');
const companyId = argument('company');
const intervalArgument = argument('interval-ms');
const intervalMs = intervalArgument === undefined ? 3_600_000 : Number(intervalArgument);
if (!Number.isSafeInteger(intervalMs) || intervalMs < 60_000 || intervalMs > 86_400_000) {
  log('error', { event: 'worker.boot_failed', code: 'RECURRING_BILLING_INTERVAL_INVALID' }, 'use --interval-ms entre 60000 e 86400000');
  process.exit(1);
}
if (companyId !== undefined && tenantId === undefined) {
  log('error', { event: 'worker.boot_failed', code: 'RECURRING_BILLING_TENANT_REQUIRED' }, 'informe --tenant junto com --company');
  process.exit(1);
}

const config = ConfigService.fromEnv();
startProductionGates(config.get('FISCAL_RETORNOS_HOMOLOGACAO_DIR'), {
  info: (payload, message) => log('info', payload, message),
  warn: (payload, message) => log('warn', payload, message),
});
const database = new DatabaseService(config);
// Falha fechada: sem o papel do agendador não há lista de empresas nem cache de índices.
const schedulerClient = database.getSchedulerClient();

const auditTrail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
// A trilha pede uma requisição: o worker usa uma sintética, sem sessão (actorKind: system).
const systemRequest = { id: 'worker:contratos', ip: undefined, authenticated: false } as unknown as FastifyRequest;
// F3-C1: a venda de contrato lança as parcelas no razão (trilha na transação da venda) e confere
// categoria, centro de custo e conta nos cadastros do razão. R27: o valor é o da nota do ciclo.
// R27: antes de cobrar, a rotina sabe se o emissor aceita a nota. Montado só na primeira pergunta (competência de 2027 em diante).
let providers: ReturnType<typeof createPostgresFiscalProviderRuntime> | undefined;
const emitter = liveSaleEmitter(() => (providers ??= createPostgresFiscalProviderRuntime({
  env: config.env as unknown as FiscalProviderRegistryEnv, database,
  integrationConnections: new IntegrationConnectionService({
    repository: new DrizzleIntegrationConnectionRepository(database), audit: new DrizzleIntegrationAuditRecorder(database),
    crypto: new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: 'integration-v1' }), providers: new IntegrationProviderRegistry(),
  }),
})).router);
const natureLookup = cnpjNatureLookup(config.env, { now: () => new Date() });
// PEND-328: a mercadoria da venda sai do estoque no próprio gerador (`postgresContractStock`), depois da venda e na mesma transação.
const sales = postgresContractSales(database, auditTrail, emitter, postgresBuyerNature(database, () => natureLookup, auditTrail));
const { provider, source } = createIndexRateProvider(config.env);
const indexRates = new IndexRatesService({ store: new SchedulerIndexRatesStore(schedulerClient), provider, source });

const job = postgresRecurringBillingJob({
  database,
  sales,
  audit: (event, transaction) => recordAuditMaybeInForeignTransaction(auditTrail, systemRequest, event, transaction),
  indexRates: () => indexRates,
  generation: workerGenerationGate(config, database),
});

const checkPayments = workerPaymentCheck(config, database, (scope, error) => log('warn', {
  event: 'assinatura.conferencia_falhou', ...scope,
  message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)), code: (error as { code?: string }).code,
}, 'pagamento da assinatura não conferido'));

/** Conferência dos pagamentos da assinatura: à parte do gerador, que não para se ela falhar. */
async function checkSubscriptionPayments(): Promise<void> {
  if (!checkPayments || tenantId) return;
  try {
    const totals = await checkPayments();
    if (totals.companies > 0) log(totals.failures > 0 ? 'warn' : 'info', { event: 'assinatura.conferencia', ...totals }, 'pagamentos da assinatura conferidos');
  } catch (error) {
    log('error', { event: 'assinatura.conferencia_falhou', message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)) }, 'conferência de pagamentos falhou');
  }
}

let stopping = false;
const loop: { timer?: NodeJS.Timeout } = {};

async function tick(): Promise<boolean> {
  try {
    const result = await job.run({ now: new Date(), ...(tenantId ? { tenantId } : {}), ...(companyId ? { companyId } : {}) });
    const totals = result.companies.reduce((sum, company) => ({
      companies: sum.companies + 1,
      skipped: sum.skipped + (company.acquired ? 0 : 1),
      generated: sum.generated + company.generated,
      proposed: sum.proposed + company.proposed,
      applied: sum.applied + company.applied,
      deferred: sum.deferred + company.deferred,
      ended: sum.ended + company.ended,
      failures: sum.failures + company.failures,
    }), { companies: 0, skipped: 0, generated: 0, proposed: 0, applied: 0, deferred: 0, ended: 0, failures: 0 });
    log(totals.failures > 0 ? 'warn' : 'info', { event: 'contratos.tick', runDates: [...new Set(result.companies.flatMap((company) => company.runDate ?? []))].sort(), ...totals }, 'rodada do gerador de cobranças concluída');
    return totals.failures === 0;
  } catch (error) {
    log('error', {
      event: 'contratos.tick_failed',
      message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)),
      code: (error as { code?: string }).code,
    }, 'rodada do gerador de cobranças falhou');
    return false;
  }
}

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  if (loop.timer) clearInterval(loop.timer);
  log('info', { event: 'worker.stopping', signal }, 'worker parando');
  await database.shutdown();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

if (once) {
  const ok = await tick();
  await checkSubscriptionPayments();
  await database.shutdown();
  process.exit(ok ? 0 : 1);
}

await tick();
await checkSubscriptionPayments();
loop.timer = setInterval(() => { if (!stopping) void tick().then(checkSubscriptionPayments); }, intervalMs);
log('info', { event: 'worker.started', intervalMs }, 'worker de contratos iniciado');
