/**
 * F3-D2: adaptador do SIMULADOR local de Open Finance (scripts/simuladores/open-finance-simulador.ts,
 * porta 4620). Só fala com loopback e nunca roda em produção (createBankingProvider recusa).
 *
 * Contrato HTTP do simulador (do DZ23, porque a Polp não publica envelope, retorno do banco nem
 * assinatura de aviso — ver polp.adapter.ts). Os REGISTROS de conta e de transação seguem os campos
 * documentados da Polp v2 e passam pelos mesmos mapeadores (mapPolpAccount, mapPolpTransaction):
 *   Credencial:  cabeçalhos x-api-client e x-api-secret (como na Polp)          401 → BANKING_AUTH
 *   GET    /v1/health                                   200 { status: "ok" } (sem dado de cliente)
 *   POST   /v1/connect-links { state, redirect_url }    201 { url, expires_at }
 *   POST   /v1/items/exchange { state, code }           200 { item_id, consent_expires_at }
 *                                                        400 { code: "invalid_grant" } → BANKING_INVALID_REQUEST
 *   GET    /v1/items/{item}/accounts                     200 { institution: { name }, data: [conta Polp] }
 *   GET    /v1/accounts/{conta}/transactions?item_id&fromDate&toDate&cursor
 *                                                        200 { data: [transação Polp], next_cursor }
 *   DELETE /v1/items/{item}                              204
 *   409/410 { code: "consent_expired" } → BANKING_CONSENT_EXPIRED; 429/5xx → BANKING_UNAVAILABLE
 *   Aviso:  POST na URL configurada, cabeçalho `x-dz23-signature: t=<unix>,v1=<hex>` com
 *           HMAC-SHA256(segredo, "<t>." + corpo bruto); tolerância de 5 minutos; corpo
 *           { id, type, item_id, account_id, occurred_at }.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import {
  BankingProviderError,
  type BankingAccount,
  type BankingProvider,
  type BankingTransaction,
  type BankingWebhookEvent,
  type BankingWebhookEventType,
  type ConnectLinkInput,
  type ProviderHealth,
} from './banking-provider.port.js';
import {
  MAX_WEBHOOK_BYTES,
  OPEN_FINANCE_TIMEOUT_MS,
  discardBody,
  isIsoDate,
  isRecord,
  normalizeBaseUrl,
  normalizeInstant,
  readBodyWithLimit,
  sendRequest,
  textOrNull,
  withDeadline,
  type Deadline,
} from './http.js';
import { mapPolpAccount, mapPolpTransaction } from './polp.adapter.js';

export const OPEN_FINANCE_SIMULATOR_DEFAULT_BASE_URL = 'http://127.0.0.1:4620';
export const OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_ID = 'dz23-simulador-open-finance';
export const OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_SECRET = 'segredo-do-simulador-open-finance';
export const OPEN_FINANCE_SIMULATOR_DEFAULT_WEBHOOK_SECRET = 'segredo-de-aviso-do-simulador-open-finance';
export const OPEN_FINANCE_SIGNATURE_HEADER = 'x-dz23-signature';
/** Tolerância do carimbo de tempo do aviso (regra global da F3). */
export const OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

const EVENT_TYPES: ReadonlySet<BankingWebhookEventType> = new Set(['item.updated', 'item.error', 'item.consent_expiring', 'transactions.created']);
const ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/u;

export interface SimulatorBankingAdapterOptions {
  baseUrl?: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
}

/** Assina o corpo do aviso como o simulador (exportado para o simulador e para os testes da D3). */
export function signOpenFinanceWebhook(secret: string, rawBody: Buffer | string, timestampSeconds: number): string {
  const signature = createHmac('sha256', secret).update(`${timestampSeconds}.`).update(rawBody).digest('hex');
  return `t=${timestampSeconds},v1=${signature}`;
}

function rejected(): BankingProviderError {
  return new BankingProviderError('BANKING_WEBHOOK_SIGNATURE_INVALID', 'Assinatura do aviso de Open Finance inválida.');
}

function statusError(status: number, code: unknown): BankingProviderError {
  if (status === 401 || status === 403) return new BankingProviderError('BANKING_AUTH');
  if (status === 409 || status === 410) {
    return code === 'consent_expired' || code === 'consent_revoked' ? new BankingProviderError('BANKING_CONSENT_EXPIRED') : new BankingProviderError('BANKING_INVALID_REQUEST');
  }
  if (status === 400 || status === 404 || status === 422) return new BankingProviderError('BANKING_INVALID_REQUEST');
  if (status === 429 || status >= 500) return new BankingProviderError('BANKING_UNAVAILABLE');
  return new BankingProviderError('BANKING_INVALID_RESPONSE');
}

export class SimulatorBankingAdapter implements BankingProvider {
  readonly id = 'simulador' as const;
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly webhookSecret: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly now: () => Date;

  constructor(options: SimulatorBankingAdapterOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? OPEN_FINANCE_SIMULATOR_DEFAULT_BASE_URL, 'loopback', 'OPEN_FINANCE_SIMULATOR');
    if (!options.clientId || !options.clientSecret) throw new Error('OPEN_FINANCE_SIMULATOR_CREDENTIALS_REQUIRED');
    if (!options.webhookSecret || options.webhookSecret.length < 16) throw new Error('OPEN_FINANCE_WEBHOOK_SECRET_TOO_SHORT');
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.webhookSecret = options.webhookSecret;
    this.timeoutMs = options.timeoutMs ?? OPEN_FINANCE_TIMEOUT_MS;
    this.fetchImpl = options.fetch;
    this.now = options.now ?? (() => new Date());
  }

  async createConnectLink(input: ConnectLinkInput): Promise<{ url: string; expiresAt: string }> {
    if (input.state.length < 8 || input.state.length > 1024) throw new BankingProviderError('BANKING_INVALID_REQUEST');
    const body = await this.call('POST', '/v1/connect-links', { state: input.state, redirect_url: input.redirectUrl });
    const url = isRecord(body) ? textOrNull(body.url, 2048) : null;
    const expiresAt = isRecord(body) && typeof body.expires_at === 'string' ? normalizeInstant(body.expires_at) : null;
    if (!url || !expiresAt || !url.startsWith(`${this.baseUrl}/`)) throw new BankingProviderError('BANKING_INVALID_RESPONSE');
    return { url, expiresAt };
  }

  async exchangeCallback(input: { state: string; code: string }): Promise<{ itemId: string; consentExpiresAt: string | null }> {
    if (!input.code || input.code.length > 512) throw new BankingProviderError('BANKING_INVALID_REQUEST');
    const body = await this.call('POST', '/v1/items/exchange', { state: input.state, code: input.code });
    if (!isRecord(body) || typeof body.item_id !== 'string' || !ID_PATTERN.test(body.item_id)) throw new BankingProviderError('BANKING_INVALID_RESPONSE');
    const consentExpiresAt = typeof body.consent_expires_at === 'string' ? normalizeInstant(body.consent_expires_at) : null;
    if (body.consent_expires_at !== null && body.consent_expires_at !== undefined && consentExpiresAt === null) throw new BankingProviderError('BANKING_INVALID_RESPONSE');
    return { itemId: body.item_id, consentExpiresAt };
  }

  async listAccounts(itemId: string): Promise<BankingAccount[]> {
    if (!ID_PATTERN.test(itemId)) throw new BankingProviderError('BANKING_INVALID_REQUEST');
    const body = await this.call('GET', `/v1/items/${encodeURIComponent(itemId)}/accounts`);
    if (!isRecord(body) || !Array.isArray(body.data) || !isRecord(body.institution)) throw new BankingProviderError('BANKING_INVALID_RESPONSE');
    const institutionName = textOrNull(body.institution.name, 200);
    if (!institutionName) throw new BankingProviderError('BANKING_INVALID_RESPONSE');
    return body.data.map((record) => mapPolpAccount(record, institutionName));
  }

  async listTransactions(input: { itemId: string; providerAccountId: string; from: string; to: string; cursor?: string }): Promise<{ transactions: BankingTransaction[]; nextCursor: string | null }> {
    if (!ID_PATTERN.test(input.itemId) || !ID_PATTERN.test(input.providerAccountId)) throw new BankingProviderError('BANKING_INVALID_REQUEST');
    if (!isIsoDate(input.from) || !isIsoDate(input.to) || input.from > input.to) throw new BankingProviderError('BANKING_INVALID_REQUEST');
    if (input.cursor !== undefined && (input.cursor.length === 0 || input.cursor.length > 1024)) throw new BankingProviderError('BANKING_INVALID_REQUEST');
    const query = new URLSearchParams({ item_id: input.itemId, fromDate: input.from, toDate: input.to });
    if (input.cursor) query.set('cursor', input.cursor);
    const body = await this.call('GET', `/v1/accounts/${encodeURIComponent(input.providerAccountId)}/transactions?${query.toString()}`);
    if (!isRecord(body) || !Array.isArray(body.data)) throw new BankingProviderError('BANKING_INVALID_RESPONSE');
    const next = body.next_cursor;
    if (next !== null && next !== undefined && (typeof next !== 'string' || next.length === 0 || next.length > 1024)) throw new BankingProviderError('BANKING_INVALID_RESPONSE');
    return { transactions: body.data.map(mapPolpTransaction), nextCursor: typeof next === 'string' ? next : null };
  }

  async revoke(itemId: string): Promise<void> {
    if (!ID_PATTERN.test(itemId)) throw new BankingProviderError('BANKING_INVALID_REQUEST');
    await this.call('DELETE', `/v1/items/${encodeURIComponent(itemId)}`);
  }

  verifyWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): BankingWebhookEvent {
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || rawBody.length > MAX_WEBHOOK_BYTES) throw rejected();
    const header = headers[OPEN_FINANCE_SIGNATURE_HEADER] ?? headers[OPEN_FINANCE_SIGNATURE_HEADER.toUpperCase()];
    const match = typeof header === 'string' ? /^t=(\d{1,12}),v1=([0-9a-f]{64})$/u.exec(header.trim()) : null;
    if (!match) throw rejected();
    const timestamp = Number(match[1]);
    const nowSeconds = Math.floor(this.now().getTime() / 1000);
    if (Math.abs(nowSeconds - timestamp) > OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS) throw rejected();
    const expected = createHmac('sha256', this.webhookSecret).update(`${timestamp}.`).update(rawBody).digest();
    const received = Buffer.from(match[2]!, 'hex');
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw rejected();

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw rejected();
    }
    if (!isRecord(payload)) throw rejected();
    const type = payload.type as BankingWebhookEventType;
    const occurredAt = typeof payload.occurred_at === 'string' ? normalizeInstant(payload.occurred_at) : null;
    const accountId = payload.account_id;
    if (typeof payload.id !== 'string' || !ID_PATTERN.test(payload.id) || !EVENT_TYPES.has(type) || !occurredAt) throw rejected();
    if (typeof payload.item_id !== 'string' || !ID_PATTERN.test(payload.item_id)) throw rejected();
    if (accountId !== undefined && accountId !== null && (typeof accountId !== 'string' || !ID_PATTERN.test(accountId))) throw rejected();
    return { eventId: payload.id, type, itemId: payload.item_id, providerAccountId: typeof accountId === 'string' ? accountId : null, occurredAt };
  }

  async healthCheck(): Promise<ProviderHealth> {
    const started = Date.now();
    const checkedAt = this.now().toISOString();
    try {
      const status = await withDeadline(this.timeoutMs, async (deadline) => {
        const response = await sendRequest({ network: 'loopback', fetchImpl: this.fetchImpl, url: new URL(`${this.baseUrl}/v1/health`), init: { method: 'GET', headers: this.headers() }, deadline });
        await discardBody(response);
        return response.status;
      });
      const latencyMs = Date.now() - started;
      if (status >= 200 && status < 300) return { status: 'ok', checkedAt, latencyMs, message: 'Simulador de Open Finance respondendo (dados sintéticos).' };
      if (status === 401 || status === 403) return { status: 'falha', checkedAt, latencyMs, message: 'O simulador de Open Finance recusou a credencial configurada.' };
      return { status: 'degradado', checkedAt, latencyMs, message: `O simulador de Open Finance respondeu com erro (HTTP ${status}).` };
    } catch {
      return { status: 'falha', checkedAt, latencyMs: Date.now() - started, message: 'O simulador de Open Finance não respondeu.' };
    }
  }

  private headers(): Record<string, string> {
    return { 'x-api-client': this.clientId, 'x-api-secret': this.clientSecret, accept: 'application/json' };
  }

  private async call(method: 'GET' | 'POST' | 'DELETE', path: string, body?: Record<string, unknown>): Promise<unknown> {
    return withDeadline(this.timeoutMs, async (deadline: Deadline) => {
      const headers = this.headers();
      if (body) headers['content-type'] = 'application/json';
      const response = await sendRequest({
        network: 'loopback',
        fetchImpl: this.fetchImpl,
        url: new URL(`${this.baseUrl}${path}`),
        init: body ? { method, headers, body: JSON.stringify(body) } : { method, headers },
        deadline,
      });
      const raw = await readBodyWithLimit(response, deadline);
      let parsed: unknown = null;
      if (raw.length > 0) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          if (response.ok) throw new BankingProviderError('BANKING_INVALID_RESPONSE');
        }
      }
      if (!response.ok) throw statusError(response.status, isRecord(parsed) ? parsed.code : undefined);
      return parsed;
    });
  }
}
