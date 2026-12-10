/**
 * F3-E7: SMS da régua pela Zenvia (recomendação da K1), API v2 pública
 * (https://zenvia.github.io/zenvia-openapi-spec/v2/, `openapi.json`, lida em 2026-12-08):
 *
 *   POST {base}/v2/channels/sms/messages   `X-API-TOKEN: <token>`
 *        { from: <remetente da integração>, to: <55DDDNÚMERO>, externalId: <chave do despacho>, contents: [{ type: 'text', text }] }
 *        200 { id, … }  — o `id` é o id do provedor (volta nos eventos de status);
 *        erro { code, message } (401 AUTHENTICATION_ERROR, 400 VALIDATION_ERROR, 500 INTERNAL_ERROR).
 *   GET  {base}/v2/subscriptions            saúde sem custo (não manda mensagem, não lê dado de cliente).
 *
 * Retorno de entrega: a Zenvia entrega `MESSAGE_STATUS` ao webhook da assinatura e NÃO assina o corpo; a
 * assinatura aceita cabeçalhos próprios, então a régua cadastra `x-dz23-webhook-token: <ZENVIA_WEBHOOK_TOKEN>`
 * e `verifyZenviaStatusCallback` confere em tempo constante. A Zenvia não deduplica por `externalId`: a
 * garantia "uma por dia" é do despacho da régua (banco), não do provedor.
 *
 * O texto do SMS nunca vai para log nem para erro.
 */
import { timingSafeEqual } from 'node:crypto';

import { MESSAGES_SIMULATOR_CREDENTIALS, MessageChannelError, normalizeBrazilPhone, readDunningChannelsEnv, trimBaseUrl } from './channel.port.js';

import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { ProviderHealth } from '../../integrations/provider-health.types.js';
import type { ProviderHealthEntryFactory, ProviderMode } from '../../integrations/health/registry.js';
import type { DunningChannelsEnv, MessageChannel, OutgoingMessage } from './channel.port.js';

export type DeliveryReceiptStatus = 'enviada' | 'entregue' | 'lida' | 'falhou';
export interface DeliveryReceipt {
  providerMessageId: string;
  status: DeliveryReceiptStatus;
  at: string;
}

export const ZENVIA_WEBHOOK_TOKEN_HEADER = 'x-dz23-webhook-token';
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_SMS_CHARS = 1_000;

export interface ZenviaSmsChannelOptions {
  baseUrl: string;
  apiToken: string;
  from: string;
  /** `zenvia` (real) ou `simulador`. */
  provider: 'zenvia' | 'simulador';
  fetch?: typeof fetch;
  timeoutMs?: number;
}

async function readLimited(response: Response): Promise<string> {
  const text = await response.text();
  return text.length > MAX_RESPONSE_BYTES ? text.slice(0, MAX_RESPONSE_BYTES) : text;
}

/** Erro de rede ANTES de a requisição sair (conexão recusada, DNS): não tentado. Prazo esgotado: incerto. */
function networkFailure(error: unknown, prefix: 'SMS' | 'WHATSAPP' | 'EMAIL'): MessageChannelError {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : '';
  if ((error as { name?: unknown } | null)?.name === 'TimeoutError' || (error as { name?: unknown } | null)?.name === 'AbortError') {
    return new MessageChannelError(`${prefix}_PROVIDER_TIMEOUT`, 'uncertain');
  }
  if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET_BEFORE_SEND', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return new MessageChannelError(`${prefix}_PROVIDER_UNREACHABLE`, 'not_attempted');
  }
  return new MessageChannelError(`${prefix}_PROVIDER_UNAVAILABLE`, 'uncertain');
}

export { networkFailure as channelNetworkFailure };

export class ZenviaSmsChannel implements MessageChannel {
  readonly channel = 'sms' as const;
  readonly provider: 'zenvia' | 'simulador';
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: ZenviaSmsChannelOptions) {
    this.provider = options.provider;
    this.baseUrl = trimBaseUrl(options.baseUrl);
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async send(_scope: FinanceScope, message: OutgoingMessage): Promise<{ providerMessageId: string }> {
    const to = normalizeBrazilPhone(message.to);
    if (!to) throw new MessageChannelError('SMS_RECIPIENT_INVALID', 'not_attempted');
    const text = message.body.trim();
    if (!text || text.length > MAX_SMS_CHARS) throw new MessageChannelError('SMS_TEXT_INVALID', 'not_attempted');
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}/v2/channels/sms/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-api-token': this.options.apiToken },
        body: JSON.stringify({ from: this.options.from, to, externalId: message.idempotencyKey.slice(0, 200), contents: [{ type: 'text', text }] }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw networkFailure(error, 'SMS');
    }
    const raw = await readLimited(response).catch(() => '');
    if (response.status === 401 || response.status === 403) throw new MessageChannelError('SMS_PROVIDER_AUTH', 'rejected');
    if (response.status >= 400 && response.status < 500) throw new MessageChannelError('SMS_PROVIDER_REJECTED', 'rejected');
    if (!response.ok) throw new MessageChannelError('SMS_PROVIDER_UNAVAILABLE', 'uncertain');
    let id: unknown;
    try {
      id = (JSON.parse(raw) as { id?: unknown }).id;
    } catch {
      id = undefined;
    }
    if (typeof id !== 'string' || id.trim() === '' || id.length > 200) throw new MessageChannelError('SMS_PROVIDER_RESPONSE_INVALID', 'uncertain');
    return { providerMessageId: id };
  }

  async healthCheck(_scope?: FinanceScope): Promise<ProviderHealth> {
    const started = Date.now();
    const checkedAt = new Date(started).toISOString();
    try {
      const response = await this.fetcher(`${this.baseUrl}/v2/subscriptions`, {
        method: 'GET', headers: { accept: 'application/json', 'x-api-token': this.options.apiToken }, redirect: 'error', signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel().catch(() => undefined);
      const latencyMs = Date.now() - started;
      if (response.ok) return { status: 'ok', checkedAt, latencyMs, message: this.provider === 'simulador' ? 'Simulador de SMS respondeu.' : 'A Zenvia respondeu.' };
      if (response.status === 401 || response.status === 403) return { status: 'falha', checkedAt, latencyMs, message: 'A Zenvia recusou o token de SMS.' };
      return { status: 'falha', checkedAt, latencyMs, message: 'A Zenvia não respondeu como esperado.' };
    } catch {
      return { status: 'falha', checkedAt, latencyMs: Date.now() - started, message: 'Não foi possível falar com o provedor de SMS.' };
    }
  }
}

function headerValue(headers: Readonly<Record<string, string | string[] | undefined>>, name: string): string | undefined {
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  const value = found?.[1];
  return Array.isArray(value) ? value[0] : value;
}

export function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const ZENVIA_STATUS: Readonly<Record<string, DeliveryReceiptStatus>> = {
  SENT: 'enviada', DELIVERED: 'entregue', READ: 'lida', NOT_DELIVERED: 'falhou', REJECTED: 'falhou',
};

function invalidReceipt(): MessageChannelError {
  return new MessageChannelError('DUNNING_RECEIPT_INVALID', 'rejected', 'DUNNING_RECEIPT_INVALID: retorno de entrega inválido');
}

/**
 * Confere o retorno de entrega da Zenvia (`MESSAGE_STATUS`): cabeçalho secreto da assinatura em tempo
 * constante, corpo JSON até 256 KB. Lança `DUNNING_RECEIPT_INVALID` sem detalhe.
 */
export function verifyZenviaStatusCallback(rawBody: string | Buffer, headers: Readonly<Record<string, string | string[] | undefined>>, expectedToken: string): DeliveryReceipt[] {
  const token = headerValue(headers, ZENVIA_WEBHOOK_TOKEN_HEADER);
  if (!expectedToken || expectedToken.length < 24 || typeof token !== 'string' || !constantTimeEquals(token, expectedToken)) throw invalidReceipt();
  const text = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  if (text.length > 256 * 1024) throw invalidReceipt();
  let event: { type?: unknown; messageId?: unknown; message?: { id?: unknown }; messageStatus?: { code?: unknown; timestamp?: unknown } };
  try {
    event = JSON.parse(text) as typeof event;
  } catch {
    throw invalidReceipt();
  }
  if (event?.type !== 'MESSAGE_STATUS') throw invalidReceipt();
  const id = typeof event.message?.id === 'string' ? event.message.id : event.messageId;
  const code = event.messageStatus?.code;
  const status = typeof code === 'string' ? ZENVIA_STATUS[code] : undefined;
  if (typeof id !== 'string' || id === '' || id.length > 200 || !status) throw invalidReceipt();
  const at = typeof event.messageStatus?.timestamp === 'string' && !Number.isNaN(Date.parse(event.messageStatus.timestamp))
    ? new Date(event.messageStatus.timestamp).toISOString() : new Date().toISOString();
  return [{ providerMessageId: id, status, at }];
}

/** SMS pelo ambiente: `null` = não configurado (a régua pula o canal com motivo). */
export function smsChannelFromEnv(env: DunningChannelsEnv, options: { fetch?: typeof fetch; simulatorCredentials: { smsApiToken: string; smsFrom: string } }): ZenviaSmsChannel | null {
  if (env.SMS_PROVIDER === 'simulador') {
    return new ZenviaSmsChannel({ baseUrl: env.MESSAGES_SIMULATOR_URL, apiToken: options.simulatorCredentials.smsApiToken, from: options.simulatorCredentials.smsFrom,
      provider: 'simulador', ...(options.fetch ? { fetch: options.fetch } : {}) });
  }
  if (env.SMS_PROVIDER === 'zenvia' && env.ZENVIA_API_TOKEN && env.ZENVIA_SMS_FROM) {
    return new ZenviaSmsChannel({ baseUrl: 'https://api.zenvia.com', apiToken: env.ZENVIA_API_TOKEN, from: env.ZENVIA_SMS_FROM, provider: 'zenvia',
      ...(options.fetch ? { fetch: options.fetch } : {}) });
  }
  return null;
}

/**
 * Cartão de saúde do SMS da régua (troca o provisório da F1 em `integrations/health/index.ts`, junção).
 * Lê o ambiente da régua do `deps.env` do registro (é o `app.config.env` inteiro; os nomes do SMS chegam com a
 * junção de `config/env.ts`) — ou de `readEnv`, nos testes.
 */
export function dunningSmsHealthEntry(
  simulatorCredentials: { smsApiToken: string; smsFrom: string } = MESSAGES_SIMULATOR_CREDENTIALS,
  readEnv?: () => DunningChannelsEnv,
): ProviderHealthEntryFactory {
  return (deps) => {
    // Ambiente inválido (ex.: simulador em produção) não derruba o cartão: aparece como falha, sem enviar nada.
    const safeEnv = (): DunningChannelsEnv | null => {
      try {
        return readEnv ? readEnv() : readDunningChannelsEnv(deps.env as unknown as Readonly<Record<string, string | undefined>>);
      } catch {
        return null;
      }
    };
    return {
      id: 'sms',
      name: 'SMS',
      group: 'mensagens',
      async mode(): Promise<ProviderMode> {
        const env = safeEnv();
        if (!env) return 'sem_credencial';
        if (env.SMS_PROVIDER === 'none') return 'desligado';
        if (env.SMS_PROVIDER === 'simulador') return 'simulador';
        return env.ZENVIA_API_TOKEN && env.ZENVIA_SMS_FROM ? 'real' : 'sem_credencial';
      },
      async check(scope): Promise<ProviderHealth> {
        const checkedAt = (deps.now?.() ?? new Date()).toISOString();
        const env = safeEnv();
        if (!env) return { status: 'falha', checkedAt, latencyMs: null, message: 'O ambiente do SMS da régua está inválido (simulador em produção ou URL fora do loopback).' };
        const channel = smsChannelFromEnv(env, { simulatorCredentials });
        if (!channel) return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'SMS da régua desligado ou sem credencial (Pronto, aguardando credencial).' };
        return channel.healthCheck(scope);
      },
      nextAction(mode) {
        if (mode === 'desligado') return 'Para a régua mandar SMS, ligue SMS_PROVIDER=zenvia com o token e o remetente da Zenvia.';
        if (mode === 'sem_credencial') return 'Pronto, aguardando credencial: cadastre ZENVIA_API_TOKEN e ZENVIA_SMS_FROM.';
        return null;
      },
    };
  };
}
