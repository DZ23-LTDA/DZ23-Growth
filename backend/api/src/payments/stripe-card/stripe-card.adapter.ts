/**
 * F3-E4: link de cartão em até 12x pelo Stripe, na CONTA CONECTADA da empresa (DEC-57).
 *
 * Superfície escolhida: Stripe Checkout Session (página hospedada pelo Stripe), conferida em 2026-12-02 em
 *   https://docs.stripe.com/api/checkout/sessions/create
 *   - `mode=payment`, `line_items[0][price_data]` (currency `brl`, `unit_amount` em centavos),
 *     `payment_method_types[0]=card`, `payment_method_options[card][installments][enabled]`
 *     ("Setting to true enables installments for this Checkout Session"), `client_reference_id`
 *     (até 200 caracteres), `metadata`, `payment_intent_data[metadata]`, `expires_at` (30 min a 24 h),
 *     `success_url`, `cancel_url`, `customer_email`, `locale=pt-BR`;
 *   - `GET /v1/checkout/sessions/{id}` e `POST /v1/checkout/sessions/{id}/expire` (cancelar);
 *   - cabeçalho `Stripe-Account: acct_…` (conta conectada) e `Idempotency-Key` = `chargeId`.
 * Webhook: o MESMO formato e a MESMA verificação do ingresso de eventos do Stripe Connect que já existe
 * (`verifyStripeSignature` de billing/webhooks: HMAC-SHA256 de `t.corpo`, tolerância de 5 min, comparação
 * em tempo constante), com o segredo do endpoint de Connect (`STRIPE_CONNECT_WEBHOOK_SECRET`).
 *
 * ATENÇÃO (evidência E4/00): a página pública de parcelamento do Stripe lista hoje só México, Japão e
 * Mastercard Installments; o Brasil não aparece. O parâmetro do Checkout não restringe país, então o
 * adaptador liga as parcelas e o EMISSOR oferece as opções; se a conta BR não tiver o recurso, o Checkout
 * mostra só à vista. A prova real fica `BLOCKED` até a credencial e a confirmação na conta da dona.
 * O DZ23 não financia: `maxInstallments` (1–12) é o teto pedido e vai em `metadata` para conferência;
 * o Checkout não tem campo para limitar o número de parcelas (as opções são as do emissor).
 *
 * Rede: `stripe` sai por `fetchPinnedPublicUrl` (só https, só endereço público, só api.stripe.com);
 * `simulador` só fala com 127.0.0.1/localhost/::1 (o ambiente recusa simulador em produção).
 */
import { fetchPinnedPublicUrl } from '../../security/public-network-fetch.js';
import { verifyStripeSignature } from '../../billing/webhooks/stripe-webhook.service.js';
import type { ProviderHealth } from '../../integrations/provider-health.types.js';
import {
  PaymentProviderError,
  type ChargeKind,
  type CreateChargeInput,
  type PaymentProvider,
  type PaymentWebhookEvent,
  type ProviderCharge,
} from '../payment-provider.port.js';

export const STRIPE_API_BASE_URL = 'https://api.stripe.com';
export const STRIPE_CARD_MAX_INSTALLMENTS = 12;
export const STRIPE_CARD_TIMEOUT_MS = 10_000;
/** Mínimo de cobrança do Stripe em BRL (R$ 0,50). */
export const STRIPE_BRL_MINIMUM_CENTS = 50;
const MIN_EXPIRES_SECONDS = 30 * 60;
const MAX_EXPIRES_SECONDS = 24 * 60 * 60;
const EXPIRES_ROUNDING_SECONDS = 60 * 60;
const MAX_RESPONSE_BYTES = 256 * 1024;
const USER_AGENT = 'DZ23/1.0 (https://dz23.com.br; suporte@dz23.com.br)';

export type StripeCardMode = 'stripe' | 'simulador';

export interface StripeCardLinkAdapterOptions {
  mode: StripeCardMode;
  /** Padrão `https://api.stripe.com`; no simulador, a URL local. */
  baseUrl?: string | undefined;
  /** Chave secreta da PLATAFORMA (o Stripe é operado pelo DZ23; a empresa não guarda chave). */
  secretKey: string | undefined;
  /** Conta conectada da empresa (`acct_…`). */
  connectedAccountId: string | undefined;
  /** Segredo do endpoint de Connect (`whsec_…`). */
  webhookSecret: string | undefined;
  successUrl: string;
  cancelUrl: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
}

function isLoopbackHost(url: URL): boolean {
  const hostname = url.hostname.replace(/^\[|\]$/gu, '');
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

const rejected = (message: string, providerMessage?: string) => new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 422, message, providerMessage);
const notConfigured = () => new PaymentProviderError(
  'PAYMENT_PROVIDER_NOT_CONFIGURED',
  503,
  'O link de cartão ainda não está ligado para esta empresa. Pronto, aguardando credencial: conecte a conta Stripe da empresa em Configurações > Integrações.',
);
const unavailable = () => new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'O Stripe está indisponível agora. Tente gerar o link de novo em alguns minutos.');
const timeout = () => new PaymentProviderError('PAYMENT_PROVIDER_TIMEOUT', 504, 'O Stripe demorou para responder. Confira a cobrança antes de tentar de novo (a mesma cobrança nunca gera dois links).');
const invalidResponse = () => new PaymentProviderError('PAYMENT_PROVIDER_INVALID_RESPONSE', 502, 'O Stripe respondeu num formato inesperado. Tente de novo; se persistir, fale com o suporte.');
const authError = () => new PaymentProviderError('PAYMENT_PROVIDER_AUTH', 502, 'A credencial do Stripe foi recusada. O suporte do DZ23 precisa conferir a chave da plataforma.');
const signatureInvalid = () => new PaymentProviderError('PAYMENT_WEBHOOK_SIGNATURE_INVALID', 400, 'Assinatura do webhook inválida.');

type StripeErrorBody = { error?: { message?: unknown; code?: unknown; type?: unknown } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toIso(seconds: unknown): string | undefined {
  return typeof seconds === 'number' && Number.isInteger(seconds) ? new Date(seconds * 1000).toISOString() : undefined;
}

function safeCents(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalidResponse();
  return value;
}

/** `chargeId` do DZ23 vindo do metadata do Stripe (mesmo limite da criação: 1 a 200 caracteres). */
function isChargeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200;
}

function assertBrl(currency: unknown): void {
  if (currency !== 'brl') throw invalidResponse();
}

export class StripeCardLinkAdapter implements PaymentProvider {
  readonly id = 'stripe' as const;
  readonly supports: readonly ChargeKind[] = ['cartao_link'];

  private readonly baseUrl: string;
  private readonly mode: StripeCardMode;
  private readonly secretKey: string | undefined;
  private readonly connectedAccountId: string | undefined;
  private readonly webhookSecret: string | undefined;
  private readonly successUrl: string;
  private readonly cancelUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly now: () => Date;

  constructor(options: StripeCardLinkAdapterOptions) {
    const base = new URL(options.baseUrl ?? STRIPE_API_BASE_URL);
    if (options.mode === 'simulador' && !isLoopbackHost(base)) throw new Error('STRIPE_CARD_SIMULATOR_REQUIRES_LOOPBACK');
    if (options.mode === 'stripe' && (base.protocol !== 'https:' || base.hostname !== 'api.stripe.com' || base.port !== '')) {
      throw new Error('STRIPE_CARD_BASE_URL_NOT_ALLOWED');
    }
    if (base.username || base.password || base.search || base.hash) throw new Error('STRIPE_CARD_BASE_URL_INVALID');
    this.baseUrl = base.toString().replace(/\/+$/u, '');
    this.mode = options.mode;
    this.secretKey = options.secretKey?.trim() || undefined;
    this.connectedAccountId = options.connectedAccountId?.trim() || undefined;
    this.webhookSecret = options.webhookSecret?.trim() || undefined;
    this.successUrl = options.successUrl;
    this.cancelUrl = options.cancelUrl;
    this.timeoutMs = options.timeoutMs ?? STRIPE_CARD_TIMEOUT_MS;
    this.fetchImpl = options.fetch;
    this.now = options.now ?? (() => new Date());
  }

  private configured(): { secretKey: string; account: string } | null {
    if (!this.secretKey || !this.connectedAccountId || !/^acct_[A-Za-z0-9]+$/u.test(this.connectedAccountId)) return null;
    return { secretKey: this.secretKey, account: this.connectedAccountId };
  }

  async createCharge(input: CreateChargeInput): Promise<ProviderCharge> {
    if (input.kind !== 'cartao_link') throw rejected('O Stripe só gera link de cartão (cartao_link) no DZ23.');
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents < STRIPE_BRL_MINIMUM_CENTS) {
      throw rejected('O valor mínimo de uma cobrança por cartão é R$ 0,50.');
    }
    const maxInstallments = input.maxInstallments ?? 1;
    if (!Number.isInteger(maxInstallments) || maxInstallments < 1 || maxInstallments > STRIPE_CARD_MAX_INSTALLMENTS) {
      throw rejected('O número de parcelas vai de 1 a 12.');
    }
    const expiresAt = this.expiresAtSeconds(input);
    const description = input.description.trim();
    if (!description || description.length > 250) throw rejected('A descrição da cobrança precisa ter de 1 a 250 caracteres.');
    if (!input.chargeId || input.chargeId.length > 200) throw rejected('Identificador da cobrança inválido.');
    const config = this.configured();
    if (!config) throw notConfigured();

    const form = new URLSearchParams();
    form.set('mode', 'payment');
    form.set('payment_method_types[0]', 'card');
    form.set('payment_method_options[card][installments][enabled]', maxInstallments > 1 ? 'true' : 'false');
    form.set('line_items[0][quantity]', '1');
    form.set('line_items[0][price_data][currency]', 'brl');
    form.set('line_items[0][price_data][unit_amount]', String(input.amountCents));
    form.set('line_items[0][price_data][product_data][name]', description);
    form.set('client_reference_id', input.chargeId);
    form.set('metadata[chargeId]', input.chargeId);
    form.set('metadata[maxInstallments]', String(maxInstallments));
    form.set('payment_intent_data[metadata][chargeId]', input.chargeId);
    form.set('payment_intent_data[metadata][dz23Surface]', 'checkout');
    form.set('expires_at', String(expiresAt));
    form.set('success_url', this.successUrl);
    form.set('cancel_url', this.cancelUrl);
    form.set('locale', 'pt-BR');
    if (input.payer.email) form.set('customer_email', input.payer.email);

    const session = await this.request(config, 'POST', '/v1/checkout/sessions', form, input.chargeId);
    return this.toCharge(session);
  }

  /**
   * `expires_at` DETERMINÍSTICO para o mesmo `chargeId` (a Idempotency-Key): o Stripe responde
   * `idempotency_error` se a mesma chave voltar com outro corpo. Preferência: `expiresAt` dado por quem chama
   * (a E1 grava na cobrança e repete igual). Sem ele: `agora + validade` arredondado para baixo à hora cheia
   * (estável para novas tentativas na mesma hora); se isso ficar abaixo do mínimo de 30 min, sobe uma hora.
   */
  private expiresAtSeconds(input: CreateChargeInput): number {
    const nowSeconds = Math.floor(this.now().getTime() / 1000);
    if (input.expiresAt !== undefined) {
      const parsed = typeof input.expiresAt === 'string' ? Date.parse(input.expiresAt) : Number.NaN;
      if (!Number.isFinite(parsed)) throw rejected('Validade do link de cartão inválida.');
      const seconds = Math.floor(parsed / 1000);
      if (seconds <= nowSeconds) throw rejected('A validade deste link de cartão já passou. Gere uma cobrança nova.');
      // O Stripe recusa sessão que expira em menos de 30 min: recusa aqui, antes de qualquer chamada.
      if (seconds < nowSeconds + MIN_EXPIRES_SECONDS) throw rejected('O link de cartão precisa valer pelo menos 30 minutos. Gere uma cobrança nova.');
      if (seconds > nowSeconds + MAX_EXPIRES_SECONDS) throw rejected('O link de cartão vale no máximo 24 horas. Ajuste a validade e gere de novo.');
      return seconds;
    }
    const expiresIn = input.expiresInSeconds ?? MAX_EXPIRES_SECONDS;
    if (!Number.isInteger(expiresIn) || expiresIn < MIN_EXPIRES_SECONDS || expiresIn > MAX_EXPIRES_SECONDS) {
      throw rejected('O link de cartão vale de 30 minutos a 24 horas. Ajuste a validade e gere de novo.');
    }
    const rounded = Math.floor((nowSeconds + expiresIn) / EXPIRES_ROUNDING_SECONDS) * EXPIRES_ROUNDING_SECONDS;
    return rounded < nowSeconds + MIN_EXPIRES_SECONDS ? rounded + EXPIRES_ROUNDING_SECONDS : rounded;
  }

  async getCharge(providerChargeId: string): Promise<ProviderCharge> {
    const config = this.configured();
    if (!config) throw notConfigured();
    return this.toCharge(await this.request(config, 'GET', `/v1/checkout/sessions/${encodeSessionId(providerChargeId)}`));
  }

  async cancelCharge(providerChargeId: string): Promise<void> {
    const config = this.configured();
    if (!config) throw notConfigured();
    await this.request(config, 'POST', `/v1/checkout/sessions/${encodeSessionId(providerChargeId)}/expire`, new URLSearchParams());
  }

  verifyWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): PaymentWebhookEvent[] {
    const signatureHeader = headers['stripe-signature'] ?? headers['Stripe-Signature'];
    const verification = verifyStripeSignature({ payload: rawBody, signatureHeader, secret: this.webhookSecret });
    if (!verification.valid) throw signatureInvalid();

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw signatureInvalid();
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'string' || typeof parsed.type !== 'string' || !isRecord(parsed.data) || !isRecord(parsed.data.object)) {
      throw signatureInvalid();
    }
    // Um endpoint de Connect recebe eventos de todas as contas conectadas: o adaptador da empresa só aceita
    // os da própria conta (o adaptador da plataforma, sem conta, aceita qualquer uma e o roteador resolve).
    if (this.connectedAccountId && parsed.account !== this.connectedAccountId) throw signatureInvalid();

    const eventId = parsed.id;
    const occurredAt = toIso(parsed.created) ?? this.now().toISOString();
    const object = parsed.data.object;
    switch (parsed.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        if (typeof object.id !== 'string' || object.payment_status !== 'paid') return [];
        assertBrl(object.currency);
        return [{ eventId, type: 'charge.paid', providerChargeId: object.id, paidCents: safeCents(object.amount_total), paidAt: occurredAt }];
      }
      case 'checkout.session.expired':
        if (typeof object.id !== 'string') throw invalidResponse();
        return [{ eventId, type: 'charge.expired', providerChargeId: object.id, occurredAt }];
      case 'payment_intent.succeeded': {
        const metadata = isRecord(object.metadata) ? object.metadata : {};
        // PaymentIntent nascido do Checkout: a baixa vem do evento da sessão (nunca duas baixas).
        if (metadata.dz23Surface !== 'payment_intent' || typeof object.id !== 'string') return [];
        assertBrl(object.currency);
        return [{ eventId, type: 'charge.paid', providerChargeId: object.id, paidCents: safeCents(object.amount_received), paidAt: occurredAt }];
      }
      case 'charge.refunded': {
        // No Stripe real o `charge.refunded` não traz o id da sessão do Checkout. O que liga o estorno à
        // cobrança é o `chargeId` do DZ23 que o adaptador grava em `payment_intent_data[metadata]`: lido do
        // metadata da cobrança (herdado do PaymentIntent) ou do PaymentIntent expandido. Só depois os fallbacks.
        const metadata = isRecord(object.metadata) ? object.metadata : {};
        const paymentIntent = isRecord(object.payment_intent) ? object.payment_intent : null;
        const intentMetadata = paymentIntent && isRecord(paymentIntent.metadata) ? paymentIntent.metadata : {};
        const chargeId = [metadata.chargeId, intentMetadata.chargeId].find(isChargeId);
        const paymentIntentId = typeof object.payment_intent === 'string' ? object.payment_intent
          : paymentIntent && typeof paymentIntent.id === 'string' ? paymentIntent.id : null;
        const sessionId = typeof metadata.dz23CheckoutSessionId === 'string' ? metadata.dz23CheckoutSessionId : null;
        const providerChargeId = chargeId ? paymentIntentId ?? sessionId : sessionId ?? paymentIntentId;
        if (!providerChargeId) throw invalidResponse();
        // REQ-F3-020: o Stripe avisa também o estorno parcial; `amount_refunded` é o total já estornado e `refunded` só é true no valor todo.
        // https://docs.stripe.com/api/charges/object (01/01/2027)
        const total = object.amount_refunded;
        const refundedTotalCents = typeof total === 'number' && Number.isSafeInteger(total) && total > 0 ? total : object.refunded === false ? null : undefined;
        return [{ eventId, type: 'charge.refunded', providerChargeId, ...(chargeId ? { chargeId } : {}), occurredAt, ...(refundedTotalCents === undefined ? {} : { refundedTotalCents }) }];
      }
      default:
        return [];
    }
  }

  async healthCheck(): Promise<ProviderHealth> {
    const checkedAt = this.now().toISOString();
    const config = this.configured();
    if (!config) {
      return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Pronto, aguardando credencial: falta conectar a conta Stripe da empresa.' };
    }
    const started = Date.now();
    try {
      const account = await this.request(config, 'GET', `/v1/accounts/${encodeURIComponent(config.account)}`, undefined, undefined, false);
      const latencyMs = Date.now() - started;
      return account.charges_enabled === true
        ? { status: 'ok', checkedAt, latencyMs, message: 'Conta Stripe da empresa pronta para receber cartão.' }
        : { status: 'degradado', checkedAt, latencyMs, message: 'A conta Stripe da empresa ainda não aceita cobranças. Termine o cadastro no Stripe.' };
    } catch (error) {
      const latencyMs = Date.now() - started;
      const message = error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_AUTH'
        ? 'A credencial do Stripe foi recusada.'
        : 'O Stripe não respondeu ao teste de saúde.';
      return { status: 'falha', checkedAt, latencyMs, message };
    }
  }

  private toCharge(session: Record<string, unknown>): ProviderCharge {
    if (typeof session.id !== 'string' || session.object !== 'checkout.session') throw invalidResponse();
    const charge: ProviderCharge = { providerChargeId: session.id, status: sessionStatus(session.status, session.payment_status) };
    if (typeof session.url === 'string') charge.checkoutUrl = session.url;
    const expiresAt = toIso(session.expires_at);
    if (expiresAt) charge.expiresAt = expiresAt;
    if (charge.status === 'paga') {
      assertBrl(session.currency);
      charge.paidCents = safeCents(session.amount_total);
    }
    return charge;
  }

  private async request(
    config: { secretKey: string; account: string },
    method: 'GET' | 'POST',
    path: string,
    form?: URLSearchParams,
    idempotencyKey?: string,
    asConnectedAccount = true,
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const headers: Record<string, string> = {
      authorization: `Bearer ${config.secretKey}`,
      accept: 'application/json',
      'user-agent': USER_AGENT,
    };
    if (asConnectedAccount) headers['stripe-account'] = config.account;
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
    const init: RequestInit = { method, headers, redirect: 'error', signal: controller.signal, ...(form ? { body: form.toString() } : {}) };
    const url = new URL(`${this.baseUrl}${path}`);
    try {
      let response: Response;
      try {
        response = this.mode === 'stripe'
          ? await fetchPinnedPublicUrl(url, init, this.fetchImpl)
          : await (this.fetchImpl ?? globalThis.fetch)(url, init);
      } catch {
        if (timedOut) throw timeout();
        throw unavailable();
      }
      let text: string;
      try {
        text = await readBodyWithLimit(response);
      } catch {
        if (timedOut) throw timeout();
        throw unavailable();
      }
      if (response.status === 401 || response.status === 403) throw authError();
      if (response.status === 429 || response.status >= 500) throw unavailable();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw invalidResponse();
      }
      if (!response.ok) {
        const error = isRecord(body) ? (body as StripeErrorBody).error : undefined;
        const providerMessage = isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
        throw rejected('O Stripe recusou o pedido. Confira os dados da cobrança e tente de novo.', providerMessage);
      }
      if (!isRecord(body)) throw invalidResponse();
      return body;
    } finally {
      clearTimeout(timer);
    }
  }
}

function sessionStatus(status: unknown, paymentStatus: unknown): ProviderCharge['status'] {
  if (status === 'expired') return 'expirada';
  if (status === 'complete' && paymentStatus === 'paid') return 'paga';
  // Concluída sem pagamento = método assíncrono ainda pendente: o link segue ativo até o evento.
  if (status === 'open' || status === 'complete') return 'ativa';
  throw invalidResponse();
}

function encodeSessionId(id: string): string {
  if (!/^cs_[A-Za-z0-9_]+$/u.test(id)) throw rejected('Identificador do link de cartão inválido.');
  return encodeURIComponent(id);
}

async function readBodyWithLimit(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('too large');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
