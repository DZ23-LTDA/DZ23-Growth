/**
 * Runtime do worker dedicado da fila do omnichannel (F0-D8, A06).
 *
 * Um processo, um container (`dz23-worker-omnichannel`), mesma imagem da API. Fala com o
 * banco só como `dz23_omnichannel_worker`, que não tem privilégio em tabela: reclama,
 * renova e conclui pelas funções SECURITY DEFINER da migração 20261128130000. Não usa o
 * ConfigService da API de propósito: não precisa de JWT, Redis nem das demais variáveis, e
 * não deve receber a URL do papel da aplicação.
 *
 * Variáveis de ambiente:
 *   DATABASE_OMNICHANNEL_WORKER_URL   ** obrigatória ** -- papel dz23_omnichannel_worker
 *   DATABASE_SSL                      "true" liga TLS com verificação (padrão false)
 *   DATABASE_CONNECTION_TIMEOUT       ms para conectar (padrão 5000)
 *   DATABASE_STATEMENT_TIMEOUT        ms por comando (padrão 15000)
 *   DATABASE_IDLE_IN_TRANSACTION_TIMEOUT  ms de transação parada até o banco encerrar (padrão 60000)
 *   DATABASE_LOCK_TIMEOUT             ms de espera por trava (padrão 15000)
 *   OMNICHANNEL_WORKER_HEALTH_PORT    porta do health (padrão 3341)
 *   OMNICHANNEL_WORKER_HEALTH_HOST    interface do health (padrão 127.0.0.1)
 *   OMNICHANNEL_WORKER_INTERVAL_MS    intervalo entre rodadas (padrão 5000)
 *   OMNICHANNEL_WORKER_BATCH_SIZE     linhas por rodada (padrão 25, 1..100)
 *   OMNICHANNEL_WORKER_LEASE_MS       validade do lease (padrão 30000, 300..600000)
 *   OMNICHANNEL_API_INTERNAL_URL      URL interna da API (ex.: http://dz23-api:3333)    } F0-D8b: os dois
 *   OMNICHANNEL_WORKER_SERVICE_TOKEN  token próprio do serviço dz23-omnichannel-worker  } juntos ou nenhum
 *   OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS  prazo de cada pedido de envio (padrão 30000, 100..120000);
 *                                     precisa ser >= SOFIA_CHANNEL_SEND_TIMEOUT_MS + 5000 (F0-D8c)
 *   SOFIA_CHANNEL_SEND_TIMEOUT_MS     prazo do provedor na API (padrão 20000, o mesmo da API)
 *   OMNICHANNEL_OUTBOX_DISPATCH_MODE  opcional; `api` IGNORA URL/token (quem envia é a API; o
 *                                     worker só processa inbound e avisa no log se recebeu a
 *                                     URL, F0-D8d) e `dedicated` exige os dois (F0-D8c)
 *   OUTBOX_WORKER_ONCE                "true"/"1" faz uma rodada e encerra (teste/CLI)
 *
 * Efeitos: `inbound_received` não tem efeito externo. `outbound_send` (F0-D8b, DEC-51) só é
 * reclamado com a URL da API e o token configurados: o worker chama
 * POST /api/internal/omnichannel/outbox/:id/dispatch com o lease token, e a API envia pelo
 * provedor da empresa. O worker não tem credencial de canal nem a URL do papel da aplicação.
 * Resposta (F0-D8c, DEC-52, regra única em classifyDispatchFailure): 2xx sent/already_sent
 * conclui com o provider_message_id; 422 é permanente (dead_letter); 503
 * OUTBOUND_PROVIDER_NOT_ATTEMPTED é transitório (backoff); 409 de lease inválido é lease
 * perdido; 409 OMNICHANNEL_DISPATCH_UNCERTAIN = a API já encerrou a linha como incerta;
 * 400/401/403/404 são erro de configuração (a linha volta sem gastar tentativa; F0-D8d: o
 * worker pausa com backoff exponencial de 30 s até 15 min e tenta de novo sozinho; durante a
 * pausa o health fica 503 e volta a 200 quando uma rodada termina sem erro de configuração); o resto (timeout, conexão cortada, 5xx, 409 de envio em
 * andamento, 2xx malformado) é resultado desconhecido: o worker NÃO falha a linha (falhar a
 * devolveria à fila e permitiria reenvio); o lease vence e o próximo begin decide
 * (already_sent conclui; envio sem id do provedor vira incerto). API recusando conexão
 * (nada chegou a ela) é transitório.
 */
import { createServer } from 'node:http';

import { Pool } from 'pg';
import { z } from 'zod';

import { loadOmnichannelWorkerEnvironment } from '../config/env.js';
import { sanitizeLogErrorMessage } from '../core/log-error-serializer.js';
import { connectionLossCode, guardPool } from '../database/pool/pool-errors.js';

import {
  ALL_TENANTS_OUTBOX_SCOPE,
  FunctionOmnichannelOutboxLeaseStore,
  OMNICHANNEL_OUTBOX_MAX_ATTEMPTS,
  OmnichannelOutboxWorker,
} from '../omnichannel/index.js';

import type { Server } from 'node:http';
import { classifyDispatchFailure, OMNICHANNEL_WORKER_SERVICE_NAME, omnichannelOutboxDispatchPath } from '../omnichannel/outbound-dispatch.service.js';
import { isUnsafeInternalServiceToken } from '../config/internal-service-token.js';

import type { ChannelOutboxLease, OmnichannelOutboxEffectResult, SqlPool } from '../omnichannel/index.js';

export type OmnichannelWorkerLogger = {
  info(payload: Record<string, unknown>, message?: string): void;
  warn(payload: Record<string, unknown>, message?: string): void;
  error(payload: Record<string, unknown>, message?: string): void;
};

export type OmnichannelWorkerSettings = {
  databaseUrl: string;
  databaseSsl: boolean;
  connectionTimeoutMs: number;
  statementTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
  lockTimeoutMs: number;
  healthPort: number;
  healthHost: string;
  intervalMs: number;
  batchSize: number;
  leaseMs: number;
  once: boolean;
  apiInternalUrl: string | undefined;
  serviceToken: string | undefined;
  dispatchTimeoutMs: number;
  providerSendTimeoutMs: number;
  /** F0-D8d: modo api recebeu OMNICHANNEL_API_INTERNAL_URL (o compose passa sempre) e ignorou. */
  dispatchRouteIgnored: boolean;
};

/** Folga mínima entre o prazo do provedor (na API) e o prazo do pedido do worker. */
export const OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MARGIN_MS = 5_000;

export type OmnichannelWorkerPool = SqlPool & { end(): Promise<void> };

export type OmnichannelWorkerHandle = {
  server: Server | undefined;
  tick(): Promise<void>;
  stop(): Promise<void>;
};

export type OmnichannelHealthBody = {
  backlog: number | null;
  oldestPendingSeconds: number | null;
  deadLetter: number | null;
  lastTickAt: string | null;
  error?: string;
  code?: string;
  retryAt?: string;
};

const flag = z.enum(['true', 'false', '1', '0']).optional().transform((value) => value === 'true' || value === '1');
const integer = (fallback: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(fallback);

const settingsSchema = z.object({
  DATABASE_OMNICHANNEL_WORKER_URL: z.string().trim().url(),
  DATABASE_SSL: flag,
  DATABASE_CONNECTION_TIMEOUT: integer(5_000, 100, 120_000),
  DATABASE_STATEMENT_TIMEOUT: integer(15_000, 100, 600_000),
  DATABASE_IDLE_IN_TRANSACTION_TIMEOUT: integer(60_000, 1_000, 600_000),
  DATABASE_LOCK_TIMEOUT: integer(15_000, 100, 600_000),
  OMNICHANNEL_WORKER_HEALTH_PORT: integer(3341, 0, 65_535),
  // F0-B7: só a interface interna do contêiner por padrão (o healthcheck roda lá dentro).
  OMNICHANNEL_WORKER_HEALTH_HOST: z.string().trim().min(1).default('127.0.0.1'),
  OMNICHANNEL_WORKER_INTERVAL_MS: integer(5_000, 100, 3_600_000),
  OMNICHANNEL_WORKER_BATCH_SIZE: integer(25, 1, 100),
  OMNICHANNEL_WORKER_LEASE_MS: integer(30_000, 300, 600_000),
  OMNICHANNEL_API_INTERNAL_URL: z.string().trim().url().refine((value) => /^https?:\/\//u.test(value)).optional(),
  OMNICHANNEL_WORKER_SERVICE_TOKEN: z.string().trim().refine((value) => !isUnsafeInternalServiceToken(value)).optional(),
  OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS: integer(30_000, 100, 120_000),
  SOFIA_CHANNEL_SEND_TIMEOUT_MS: integer(20_000, 1, 120_000),
  OMNICHANNEL_OUTBOX_DISPATCH_MODE: z.enum(['api', 'dedicated']).optional(),
  OUTBOX_WORKER_ONCE: flag,
}).superRefine((value, context) => {
  // F0-D8c: o pedido à API não pode vencer antes do provedor (o envio seguiria lá e o worker
  // acharia que falhou). Prazo do worker >= prazo do provedor + folga.
  if (value.OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS < value.SOFIA_CHANNEL_SEND_TIMEOUT_MS + OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MARGIN_MS) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS'], message: 'must exceed provider timeout plus margin' });
  }
  // F0-D8c/F0-D8d: modo coerente com a API. `api` = quem envia é a API: URL e token do worker
  // são ignorados (o compose passa a URL sempre; recusar subir deixava o worker em loop).
  if (value.OMNICHANNEL_OUTBOX_DISPATCH_MODE === 'dedicated' && !value.OMNICHANNEL_API_INTERNAL_URL && !value.OMNICHANNEL_WORKER_SERVICE_TOKEN) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['OMNICHANNEL_API_INTERNAL_URL'], message: 'required' });
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['OMNICHANNEL_WORKER_SERVICE_TOKEN'], message: 'required' });
  }
  // URL e token juntos ou nenhum: um sem o outro é engano de configuração, não "só inbound".
  // No modo api os dois são ignorados (o mesmo .env serve à API, que não os usa nesse modo).
  if (value.OMNICHANNEL_OUTBOX_DISPATCH_MODE === 'api') return;
  if (value.OMNICHANNEL_API_INTERNAL_URL && !value.OMNICHANNEL_WORKER_SERVICE_TOKEN) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['OMNICHANNEL_WORKER_SERVICE_TOKEN'], message: 'required' });
  }
  if (value.OMNICHANNEL_WORKER_SERVICE_TOKEN && !value.OMNICHANNEL_API_INTERNAL_URL) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['OMNICHANNEL_API_INTERNAL_URL'], message: 'required' });
  }
});

/** Lê só as variáveis do worker; o erro cita a variável, nunca o valor (a URL tem senha). */
export function readOmnichannelWorkerSettings(source: NodeJS.ProcessEnv): OmnichannelWorkerSettings {
  const picked = Object.fromEntries(Object.keys(settingsSchema.shape).map((key) => {
    const value = source[key];
    return [key, value === undefined || value.trim() === '' ? undefined : value];
  }));
  // F0-D8c: no modo api o token do worker não serve para nada aqui (quem envia é a API).
  if (picked.OMNICHANNEL_OUTBOX_DISPATCH_MODE === 'api') picked.OMNICHANNEL_WORKER_SERVICE_TOKEN = undefined;
  const parsed = settingsSchema.safeParse(picked);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))].join(',');
    throw new Error(`OMNICHANNEL_WORKER_CONFIG_INVALID:${fields}`);
  }
  const env = parsed.data;
  return {
    databaseUrl: env.DATABASE_OMNICHANNEL_WORKER_URL,
    databaseSsl: env.DATABASE_SSL,
    connectionTimeoutMs: env.DATABASE_CONNECTION_TIMEOUT,
    statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT,
    idleInTransactionTimeoutMs: env.DATABASE_IDLE_IN_TRANSACTION_TIMEOUT,
    lockTimeoutMs: env.DATABASE_LOCK_TIMEOUT,
    healthPort: env.OMNICHANNEL_WORKER_HEALTH_PORT,
    healthHost: env.OMNICHANNEL_WORKER_HEALTH_HOST,
    intervalMs: env.OMNICHANNEL_WORKER_INTERVAL_MS,
    batchSize: env.OMNICHANNEL_WORKER_BATCH_SIZE,
    leaseMs: env.OMNICHANNEL_WORKER_LEASE_MS,
    once: env.OUTBOX_WORKER_ONCE,
    apiInternalUrl: env.OMNICHANNEL_OUTBOX_DISPATCH_MODE === 'api' ? undefined : env.OMNICHANNEL_API_INTERNAL_URL?.replace(/\/+$/u, ''),
    serviceToken: env.OMNICHANNEL_OUTBOX_DISPATCH_MODE === 'api' ? undefined : env.OMNICHANNEL_WORKER_SERVICE_TOKEN,
    dispatchTimeoutMs: env.OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS,
    providerSendTimeoutMs: env.SOFIA_CHANNEL_SEND_TIMEOUT_MS,
    dispatchRouteIgnored: env.OMNICHANNEL_OUTBOX_DISPATCH_MODE === 'api' && env.OMNICHANNEL_API_INTERNAL_URL !== undefined,
  };
}

/** Logger JSON de uma linha, no formato do pino da API, sem PII nem segredo. */
export function createOmnichannelWorkerLogger(write: (line: string) => void = (line) => process.stdout.write(line)): OmnichannelWorkerLogger {
  const at = (level: 'info' | 'warn' | 'error') => (payload: Record<string, unknown>, message?: string) => {
    write(`${JSON.stringify({ level, time: Date.now(), service: 'dz23-omnichannel-worker', ...payload, ...(message ? { msg: message } : {}) })}\n`);
  };
  return { info: at('info'), warn: at('warn'), error: at('error') };
}

const STABLE_CODE = /^[A-Z][A-Z0-9_]{0,99}$/u;
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

function effectError(reasonCode: string, flags: { permanent?: boolean; leaseLost?: boolean; awaitResult?: boolean; uncertain?: boolean; configError?: boolean } = {}): Error {
  return Object.assign(new Error(reasonCode), { name: 'OutboxDispatchFailed', reasonCode, ...flags });
}

function responseCode(body: unknown): string | undefined {
  const value = body as { error?: { code?: unknown }; code?: unknown } | null;
  const code = value?.error?.code ?? value?.code;
  return typeof code === 'string' && STABLE_CODE.test(code) ? code : undefined;
}

/**
 * F0-D8b: pede à API o envio de uma linha `outbound_send` (id + lease token). Nunca loga o
 * token; o corpo da resposta só é lido para status/provider_message_id/código.
 */
export function createOutboundDispatchClient(options: { apiInternalUrl: string; serviceToken: string; timeoutMs: number; fetch?: typeof fetch }) {
  const fetchImpl = options.fetch ?? fetch;
  return async (record: ChannelOutboxLease): Promise<{ providerMessageId: string }> => {
    let response: Response;
    try {
      response = await fetchImpl(`${options.apiInternalUrl}${omnichannelOutboxDispatchPath(record.id)}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-service-token': options.serviceToken,
          'x-internal-service-name': OMNICHANNEL_WORKER_SERVICE_NAME,
        },
        body: JSON.stringify({ leaseToken: record.leaseToken }),
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (error) {
      const value = error as { name?: string; cause?: { code?: unknown } } | null;
      if (value?.name === 'TimeoutError' || value?.name === 'AbortError') throw effectError('OUTBOX_DISPATCH_TIMEOUT', { awaitResult: true });
      // Só "não conectou" prova que o pedido não chegou à API; o resto pode ter chegado.
      const cause = typeof value?.cause?.code === 'string' ? value.cause.code : undefined;
      if (cause && NOT_CONNECTED.has(cause)) throw effectError('OUTBOX_DISPATCH_UNREACHABLE');
      throw effectError('OUTBOX_DISPATCH_CONNECTION_LOST', { awaitResult: true });
    }
    const body = await response.json().catch(() => undefined) as { data?: { status?: unknown; providerMessageId?: unknown } } | undefined;
    if (response.ok) {
      const status = body?.data?.status;
      const providerMessageId = body?.data?.providerMessageId;
      if ((status === 'sent' || status === 'already_sent') && typeof providerMessageId === 'string' && providerMessageId.length > 0 && providerMessageId.length <= 500) {
        return { providerMessageId };
      }
      throw effectError('OUTBOX_DISPATCH_RESPONSE_INVALID', { awaitResult: true });
    }
    const code = responseCode(body);
    const reason = code ?? `OUTBOX_DISPATCH_HTTP_${response.status}`;
    switch (classifyDispatchFailure(response.status, code)) {
      case 'lease_lost': throw effectError(reason, { leaseLost: true });
      case 'uncertain': throw effectError(reason, { uncertain: true });
      case 'permanent': throw effectError(reason, { permanent: true });
      case 'retry': throw effectError(reason);
      case 'config': throw effectError(reason, { configError: true });
      default: throw effectError(reason, { awaitResult: true });
    }
  };
}

/** Efeito de cada linha reclamada. `inbound_received` não tem efeito externo. */
function createProcessClaimed(dispatch: ((record: ChannelOutboxLease) => Promise<{ providerMessageId: string }>) | undefined) {
  return async (record: ChannelOutboxLease): Promise<OmnichannelOutboxEffectResult> => {
    if (record.effect === 'inbound_received') return;
    if (record.effect === 'outbound_send' && dispatch) return dispatch(record);
    const error = new Error('OUTBOX_EFFECT_UNSUPPORTED_IN_WORKER');
    error.name = 'OutboxEffectUnsupported';
    throw error;
  };
}

function errorSummary(error: unknown) {
  return {
    // F0-G (M1): sem consulta nem parâmetros de erro de banco no log do worker.
    message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)),
    code: (error as { code?: string } | null)?.code,
  };
}

export async function startOmnichannelOutboxWorker(deps: {
  settings: OmnichannelWorkerSettings;
  pool: OmnichannelWorkerPool;
  logger: OmnichannelWorkerLogger;
  exit: (code: number) => void;
  now?: () => Date;
  fetch?: typeof fetch;
}): Promise<OmnichannelWorkerHandle> {
  const { settings, pool, logger, exit } = deps;
  const now = deps.now ?? (() => new Date());
  const dispatch = settings.apiInternalUrl && settings.serviceToken
    ? createOutboundDispatchClient({ apiInternalUrl: settings.apiInternalUrl, serviceToken: settings.serviceToken, timeoutMs: settings.dispatchTimeoutMs, ...(deps.fetch ? { fetch: deps.fetch } : {}) })
    : undefined;
  const store = new FunctionOmnichannelOutboxLeaseStore(pool, { effects: dispatch ? ['inbound_received', 'outbound_send'] : ['inbound_received'] });
  const worker = new OmnichannelOutboxWorker(store, createProcessClaimed(dispatch), {
    workerId: `dz23-worker-omnichannel-${process.pid}`,
    leaseMs: settings.leaseMs,
    batchSize: settings.batchSize,
    maxAttempts: OMNICHANNEL_OUTBOX_MAX_ATTEMPTS,
    logger: { info: (data, message) => logger.info(data, message), warn: (data, message) => logger.warn(data, message) },
    now,
  });
  if (settings.dispatchRouteIgnored) {
    // F0-D8d: no modo api quem envia é a API; a URL recebida (o compose passa sempre) não é usada.
    logger.warn({ event: 'omnichannel_outbox.dispatch_route_ignored', mode: 'api' },
      'OMNICHANNEL_API_INTERNAL_URL ignored in api dispatch mode; this worker processes inbound only');
  }

  let lastTickAt: Date | null = null;
  let stopping = false;
  let inFlight: Promise<void> | undefined;

  async function runTick(): Promise<{ claimed: number; failed: number }> {
    const before = worker.metrics.failed;
    const result = await worker.runOnce(ALL_TENANTS_OUTBOX_SCOPE);
    lastTickAt = now();
    const failed = result.metrics.failed - before;
    if (result.claimed > 0) logger.info({ event: 'omnichannel_outbox.tick', claimed: result.claimed, failed }, 'omnichannel outbox tick done');
    return { claimed: result.claimed, failed };
  }

  async function tick(): Promise<void> {
    if (stopping || inFlight) return;
    inFlight = runTick().then(() => undefined, (error: unknown) => {
      logger.error({ event: 'omnichannel_outbox.tick_failed', ...errorSummary(error) }, 'omnichannel outbox tick failed');
    }).finally(() => { inFlight = undefined; });
    await inFlight;
  }

  if (settings.once) {
    let code = 0;
    try {
      const result = await runTick();
      logger.info({ event: 'omnichannel_outbox.one_shot', ...result }, 'one shot done');
      if (result.failed > 0 || worker.pause) code = 1;
    } catch (error) {
      logger.error({ event: 'omnichannel_outbox.one_shot_failed', ...errorSummary(error) }, 'one shot failed');
      code = 1;
    }
    await pool.end().catch(() => undefined);
    exit(code);
    return { server: undefined, tick: async () => undefined, stop: async () => undefined };
  }

  // Health: um tick é considerado parado depois de 3 intervalos (no mínimo 60 s).
  const staleAfterMs = Math.max(3 * settings.intervalMs, 60_000);
  async function health(): Promise<{ status: number; body: OmnichannelHealthBody }> {
    const lastTick = lastTickAt ? (lastTickAt as Date).toISOString() : null;
    // F0-D8d: pausado por erro de configuração da rota: 503 até uma rodada terminar sem erro.
    if (worker.pause) {
      return { status: 503, body: { backlog: null, oldestPendingSeconds: null, deadLetter: null, lastTickAt: lastTick, error: 'OUTBOX_DISPATCH_CONFIG_INVALID', code: worker.pause.reasonCode, retryAt: worker.pause.until.toISOString() } };
    }
    try {
      const backlog = await store.backlog();
      const fresh = lastTickAt !== null && now().getTime() - (lastTickAt as Date).getTime() <= staleAfterMs;
      return {
        status: fresh ? 200 : 503,
        body: { backlog: backlog.backlog, oldestPendingSeconds: backlog.oldestPendingSeconds, deadLetter: backlog.deadLetter, lastTickAt: lastTick, ...(fresh ? {} : { error: 'OUTBOX_TICK_STALE' }) },
      };
    } catch (error) {
      logger.warn({ event: 'omnichannel_outbox.health_unreadable', code: errorSummary(error).code }, 'health could not read backlog');
      return { status: 503, body: { backlog: null, oldestPendingSeconds: null, deadLetter: null, lastTickAt: lastTick, error: 'OUTBOX_UNREADABLE' } };
    }
  }

  const server = createServer((request, response) => {
    void (async () => {
      if (request.method === 'GET' && (request.url === '/health' || request.url === '/healthz')) {
        const result = await health();
        response.writeHead(result.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify(result.body));
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not_found' }));
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(settings.healthPort, settings.healthHost, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  logger.info({ event: 'health.listening', port: typeof address === 'object' && address ? address.port : settings.healthPort }, 'health endpoint ready');

  // Primeira rodada imediata: não espera o intervalo para drenar fila parada.
  await tick();
  const timer = setInterval(() => void tick(), settings.intervalMs);
  logger.info({ event: 'worker.started', intervalMs: settings.intervalMs, batchSize: settings.batchSize, leaseMs: settings.leaseMs, outboundDispatch: dispatch ? 'api' : 'disabled' }, 'worker started');

  async function stop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    await inFlight?.catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end().catch(() => undefined);
    logger.info({ event: 'worker.stopped' }, 'worker stopped');
  }

  return { server, tick, stop };
}

/** Entrada do processo: lê o ambiente, abre o pool do papel do worker e trata sinais. */
export async function runOmnichannelOutboxWorkerFromProcess(): Promise<void> {
  const logger = createOmnichannelWorkerLogger();
  try {
    const settings = readOmnichannelWorkerSettings(loadOmnichannelWorkerEnvironment());
    const pool = guardPool(new Pool({
      connectionString: settings.databaseUrl,
      max: 2,
      min: 0,
      connectionTimeoutMillis: settings.connectionTimeoutMs,
      statement_timeout: settings.statementTimeoutMs,
      idle_in_transaction_session_timeout: settings.idleInTransactionTimeoutMs,
      lock_timeout: settings.lockTimeoutMs,
      application_name: 'dz23-worker-omnichannel',
      ssl: settings.databaseSsl ? { rejectUnauthorized: true } : false,
    }), (error) => logger.error({ event: 'database.pool_error', code: connectionLossCode(error) }, 'database client failed'));
    const handle = await startOmnichannelOutboxWorker({ settings, pool, logger, exit: (code) => process.exit(code) });
    const shutdown = (signal: string) => {
      logger.info({ event: 'worker.stopping', signal }, 'worker stopping');
      void handle.stop().then(() => process.exit(0), () => process.exit(1));
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
  } catch (error) {
    logger.error({ event: 'worker.boot_failed', ...errorSummary(error) }, 'worker failed to boot');
    process.exit(1);
  }
}
