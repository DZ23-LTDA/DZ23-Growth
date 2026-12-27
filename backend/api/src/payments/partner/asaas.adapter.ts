/**
 * F3-E3: adaptador do parceiro regulado recomendado pela K1 — **Asaas, API v3** — atrás da porta
 * `PartnerPaymentProvider` (boleto híbrido, cobrança Pix, pagamento de boleto, Pix enviado, DDA).
 *
 * Contrato público lido em 2026-12-02 em https://docs.asaas.com (OpenAPI "Asaas" 3.0.0 de cada página;
 * cópia das páginas em evidencias/F03/E3/doc-asaas). Bases: produção https://api.asaas.com/v3,
 * sandbox https://api-sandbox.asaas.com/v3.
 *
 *   Autenticação: cabeçalho `access_token: <chave de API da conta/subconta>` + `User-Agent` (obrigatório
 *                 para contas criadas desde 13/06/2024) + `Content-Type: application/json`.
 *                 Erros: `{ "errors": [{ "code", "description" }] }`; 401 chave ausente/inválida/ambiente.
 *   Cliente:      GET  /v3/customers?cpfCnpj=…   POST /v3/customers { name, cpfCnpj, email, address,
 *                 addressNumber, province, postalCode, externalReference, notificationDisabled }
 *   Cobrança:     POST /v3/payments { customer, billingType BOLETO|PIX, value, dueDate, description (≤500),
 *                 externalReference, fine { value, type PERCENTAGE }, interest { value (% ao mês) },
 *                 discount { value, dueDateLimitDays, type FIXED } }
 *                 GET /v3/payments?externalReference=…  GET /v3/payments/{id}  DELETE /v3/payments/{id}
 *                 GET /v3/payments/{id}/identificationField → { identificationField, nossoNumero, barCode }
 *                 GET /v3/payments/{id}/pixQrCode → { encodedImage, payload, expirationDate }
 *                 (o QR Pix vale para cobranças PIX, BOLETO e UNDEFINED — boleto híbrido)
 *   Pague contas: POST /v3/bill { identificationField, scheduleDate, description, externalReference, value? }
 *                 GET /v3/bill?offset&limit (filtro só por status)  POST /v3/bill/{id}/cancel
 *   Pix enviado:  POST /v3/transfers { value, operationType PIX, pixAddressKey, pixAddressKeyType
 *                 CPF|CNPJ|EMAIL|PHONE|EVP, description, scheduleDate?, externalReference }
 *                 GET /v3/transfers?offset&limit  DELETE /v3/transfers/{id}/cancel
 *   Saúde:        GET /v3/finance/balance (a resposta não é exposta)
 *   Webhook:      POST com `{ id: "evt_…", event, dateCreated, payment|bill|transfer: {…} }` e o token
 *                 configurado no webhook no cabeçalho `asaas-access-token` — **não é HMAC e não traz
 *                 carimbo de tempo** (K1, fonte F8). Regra da K1: comparar o token em tempo constante e
 *                 só dar baixa depois de reconsultar GET /v3/payments/{id} (feito pela rota da E5 com
 *                 `getCharge`); entrega "at least once" — idempotência pelo `id` do evento.
 *
 * O QUE A DOCUMENTAÇÃO PÚBLICA NÃO TRAZ (BLOCKED, aguardando sandbox/credencial — nada foi inventado):
 *   - DDA: não existe na API do Asaas (K1, F10) → sem `PartnerDdaSource` o adaptador responde
 *     PAYMENT_PROVIDER_NOT_CONFIGURED; a fonte real prevista é o Super DDA do Polp (K1, F34).
 *   - Chave de idempotência na API: não há; a idempotência é `externalReference` = id do DZ23 +
 *     consulta antes de criar (cobrança: filtro documentado `externalReference`; pague contas e
 *     transferências: sem filtro, varredura limitada a 5 páginas de 100; lista maior que isso →
 *     PAYMENT_CANCEL_UNCONFIRMED, nunca "não existe"). A garantia durável é do chamador (E1/E8 travam
 *     a tentativa no banco e gravam o id do parceiro antes de qualquer nova tentativa).
 *   - Formato da chave Pix de telefone em `pixAddressKey`: enviada como `+55DDNNNNNNNNN` (padrão DICT).
 *   - Fuso de `dateCreated` do webhook e de `paymentDate`: repassados como vêm (só aviso; a verdade é a
 *     reconsulta).
 *   - Carência de multa (`graceDays`) e desconto depois do vencimento: sem campo no contrato → recusa.
 *
 * Rede: `public` (produção/sandbox) sai por `fetchPinnedPublicUrl` (só https, só endereço público);
 * `loopback` (simulador local, nunca em produção) só fala com 127.0.0.1/localhost/::1. Prazo de 10 s
 * por operação inteira. Dinheiro: centavos inteiros na porta; decimal com 2 casas no corpo do parceiro.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

import { boletoAmountCents, isValidLinhaDigitavel, normalizeLinhaDigitavel } from '../../../../shared/src/boleto.js';
import { businessToday } from '../../../../shared/src/finance.js';
import { MoneyError, toCents } from '../../../../shared/src/money.js';
import { detectPixKey, isValidBrCode } from '../../../../shared/src/pix.js';
import { fetchPinnedPublicUrl } from '../../security/public-network-fetch.js';
import { PaymentProviderError } from '../payment-provider.port.js';

import type { ChargeTerms } from '../../../../shared/src/finance.js';
import type { ProviderHealth } from '../../integrations/provider-health.types.js';
import type {
  ChargeKind,
  CreateChargeInput,
  PaymentProviderErrorCode,
  PaymentProviderId,
  PaymentWebhookEvent,
  ProviderCharge,
} from '../payment-provider.port.js';
import type { PartnerDdaBoleto, PartnerDdaSource, PartnerPaymentAttempt, PartnerPaymentLookup, PartnerPaymentProvider, PartnerPaymentResult, PartnerPaymentStatus } from './partner.port.js';

export const ASAAS_DEFAULT_BASE_URL = 'https://api.asaas.com';
export const ASAAS_SANDBOX_BASE_URL = 'https://api-sandbox.asaas.com';
export const ASAAS_TIMEOUT_MS = 10_000;
export const ASAAS_USER_AGENT = 'DZ23-ERP/1.0';
export const ASAAS_WEBHOOK_TOKEN_HEADER = 'asaas-access-token';
/** Corpo bruto máximo do webhook (regra global da F3). */
export const PARTNER_WEBHOOK_MAX_BYTES = 256 * 1024;

const MAX_RESPONSE_BYTES = 1024 * 1024;
const LOOKUP_PAGE_LIMIT = 100;
const MAX_LOOKUP_PAGES = 5;
const MAX_DESCRIPTION = 500;
/** Valor máximo da linha digitável (10 dígitos): R$ 99.999.999,99. */
const MAX_BOLETO_CENTS = 9_999_999_999;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const DAY_MS = 86_400_000;
const REFERENCE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** `externalReference` como veio de fora: só passa o que tem a forma do id de uma cobrança do DZ23. */
const referenceOf = (payment: Json): { reference?: string } =>
  (typeof payment.externalReference === 'string' && REFERENCE_PATTERN.test(payment.externalReference) ? { reference: payment.externalReference.toLowerCase() } : {});

const PAYMENT_STATUS: Readonly<Record<string, ProviderCharge['status']>> = Object.freeze({
  PENDING: 'ativa',
  OVERDUE: 'ativa',
  AWAITING_RISK_ANALYSIS: 'ativa',
  // Pago, mas saldo ainda não disponível (e Pix de PF pode voltar por bloqueio cautelar): não dá baixa.
  CONFIRMED: 'ativa',
  // Recebimento em dinheiro marcado no painel do parceiro: a baixa é do DZ23, nunca automática daqui.
  RECEIVED_IN_CASH: 'ativa',
  DUNNING_REQUESTED: 'ativa',
  RECEIVED: 'paga',
  DUNNING_RECEIVED: 'paga',
  REFUNDED: 'cancelada',
  REFUND_REQUESTED: 'cancelada',
  REFUND_IN_PROGRESS: 'cancelada',
  CHARGEBACK_REQUESTED: 'cancelada',
  CHARGEBACK_DISPUTE: 'cancelada',
  AWAITING_CHARGEBACK_REVERSAL: 'cancelada',
});

const BILL_STATUS: Readonly<Record<string, PartnerPaymentStatus>> = Object.freeze({
  PENDING: 'agendado',
  BANK_PROCESSING: 'agendado',
  AWAITING_CHECKOUT_RISK_ANALYSIS_REQUEST: 'agendado',
  PAID: 'pago',
  FAILED: 'falhou',
  CANCELLED: 'falhou',
  REFUNDED: 'falhou',
});

const TRANSFER_STATUS: Readonly<Record<string, PartnerPaymentStatus>> = Object.freeze({
  PENDING: 'agendado',
  BANK_PROCESSING: 'agendado',
  DONE: 'pago',
  FAILED: 'falhou',
  CANCELLED: 'falhou',
});

const PIX_KEY_TYPE = Object.freeze({ cpf: 'CPF', cnpj: 'CNPJ', email: 'EMAIL', telefone: 'PHONE', aleatoria: 'EVP' } as const);

export type PartnerNetwork = 'public' | 'loopback';

export interface AsaasAdapterOptions {
  baseUrl?: string;
  network: PartnerNetwork;
  /** Chave de API da subconta da empresa (conexão cifrada) ou do simulador. */
  apiKey: string;
  /** Token configurado no webhook do parceiro; vazio → todo webhook é recusado (falha fechada). */
  webhookToken: string;
  dda?: PartnerDdaSource;
  timeoutMs?: number;
  userAgent?: string;
  fetch?: typeof fetch;
  now?: () => Date;
}

const error = (code: PaymentProviderErrorCode, statusCode: number, message: string, providerMessage?: string) =>
  new PaymentProviderError(code, statusCode, message, providerMessage);

const rejected = (message: string, providerMessage?: string, statusCode = 422) => error('PAYMENT_PROVIDER_REJECTED', statusCode, message, providerMessage);
const invalidResponse = () => error('PAYMENT_PROVIDER_INVALID_RESPONSE', 502, 'O parceiro de cobrança respondeu num formato inesperado. Nada foi gravado; avise o suporte do DZ23.');
const invalidWebhook = () => error('PAYMENT_PROVIDER_INVALID_RESPONSE', 400, 'Aviso do parceiro em formato inesperado; nada foi feito.');
const authError = () => error('PAYMENT_PROVIDER_AUTH', 502, 'O parceiro de cobrança recusou a chave de API da empresa. Nada foi feito; peça ao administrador para conferir a conexão em Configurações > Integrações.');
const timeoutError = () => error('PAYMENT_PROVIDER_TIMEOUT', 504, 'O parceiro de cobrança não respondeu em 10 segundos. Confira o estado da operação antes de tentar de novo.');
const unavailableError = () => error('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'O parceiro de cobrança está fora do ar agora. Tente de novo em alguns minutos.');
const signatureInvalid = () => error('PAYMENT_WEBHOOK_SIGNATURE_INVALID', 400, 'Aviso recusado.');
/**
 * Estado inconclusivo: o parceiro tem um pagamento divergente do aprovado e o DZ23 não conseguiu confirmar o
 * cancelamento (ou ele já foi executado). Nunca é "cancelado" nem sucesso: a E8 trata como "precisa de humano".
 */
const cancelUnconfirmed = (message: string) => error('PAYMENT_CANCEL_UNCONFIRMED', 502, message);

class ResponseTooLargeError extends Error {}

type Deadline = { signal: AbortSignal; timedOut: () => boolean };
type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopbackHost(url: URL): boolean {
  const hostname = url.hostname.replace(/^\[|\]$/gu, '');
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function isValidDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** Centavos inteiros → número decimal com 2 casas exatas para o corpo do parceiro. */
export function centsToDecimal(cents: number): number {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new MoneyError('MONEY_INVALID');
  return Number(`${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`);
}

/** Valor decimal do parceiro → centavos; formato fora do esperado → null. */
function decimalToCents(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  try {
    return toCents(value);
  } catch (caught) {
    if (caught instanceof MoneyError) return null;
    throw caught;
  }
}

/** bp → percentual com até 2 casas (200 bp → 2; 125 bp → 1.25). */
function bpToPercent(bp: number): number {
  return Number((bp / 100).toFixed(2));
}

function assertBp(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) throw rejected('Multa ou juros fora do intervalo aceito (0 a 100 %).');
}

function header(headers: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name) return value;
  return undefined;
}

/** Igualdade em tempo constante (resumos SHA-256 do mesmo tamanho; o tamanho do token não vaza). */
function constantTimeEqual(received: string, expected: string): boolean {
  const a = createHash('sha256').update(received, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b) && received.length === expected.length;
}

function providerMessageOf(body: unknown): string | undefined {
  if (!isRecord(body) || !Array.isArray(body.errors)) return undefined;
  const descriptions = body.errors
    .map((item) => (isRecord(item) && typeof item.description === 'string' ? item.description : null))
    .filter((item): item is string => item !== null && item.length > 0);
  if (descriptions.length === 0) return undefined;
  return descriptions.join('; ').slice(0, 300);
}

async function readBodyWithLimit(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class AsaasAdapter implements PartnerPaymentProvider {
  readonly id: PaymentProviderId;
  readonly supports: readonly ChargeKind[] = Object.freeze(['boleto_pix', 'pix'] as const);
  private readonly baseUrl: string;
  private readonly network: PartnerNetwork;
  private readonly apiKey: string;
  private readonly webhookToken: string;
  private readonly dda: PartnerDdaSource | undefined;
  private readonly timeoutMs: number;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly now: () => Date;

  constructor(options: AsaasAdapterOptions) {
    const base = new URL(options.baseUrl ?? ASAAS_DEFAULT_BASE_URL);
    if (options.network === 'public' && base.protocol !== 'https:') throw new Error('PARTNER_BASE_URL_MUST_USE_HTTPS');
    if (options.network === 'loopback' && !isLoopbackHost(base)) throw new Error('PARTNER_SIMULATOR_REQUIRES_LOOPBACK');
    if (base.username || base.password || base.search || base.hash) throw new Error('PARTNER_BASE_URL_INVALID');
    if (!options.apiKey) throw new Error('PARTNER_API_KEY_REQUIRED');
    this.id = options.network === 'public' ? 'parceiro_asaas' : 'simulador';
    // A base pode vir com ou sem o /v3 final (a documentação mostra as duas formas).
    this.baseUrl = base.toString().replace(/\/+$/u, '').replace(/\/v3$/u, '');
    this.network = options.network;
    this.apiKey = options.apiKey;
    this.webhookToken = options.webhookToken ?? '';
    this.dda = options.dda;
    this.timeoutMs = options.timeoutMs ?? ASAAS_TIMEOUT_MS;
    this.userAgent = options.userAgent ?? ASAAS_USER_AGENT;
    this.fetchImpl = options.fetch;
    this.now = options.now ?? (() => new Date());
  }

  // ---------------------------------------------------------------- cobranças

  async createCharge(input: CreateChargeInput): Promise<ProviderCharge> {
    if (input.kind !== 'boleto_pix' && input.kind !== 'pix') throw rejected('Este tipo de cobrança não sai pelo parceiro de boleto e Pix.');
    const billingType = input.kind === 'boleto_pix' ? 'BOLETO' : 'PIX';
    if (typeof input.chargeId !== 'string' || input.chargeId.length < 8 || input.chargeId.length > 100) throw rejected('Identificador da cobrança inválido.');
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0 || input.amountCents > MAX_BOLETO_CENTS) throw rejected('Valor da cobrança inválido.');
    const dueDate = input.dueDate ?? (input.kind === 'pix' ? businessToday(this.now(), input.timeZone) : null);
    if (!isValidDate(dueDate)) throw rejected('Boleto precisa de vencimento válido (AAAA-MM-DD).');
    const document = input.payer.document?.value.replace(/\D/gu, '') ?? '';
    if (!/^\d{11}$|^\d{14}$/u.test(document)) throw rejected('O parceiro exige CPF ou CNPJ do pagador. Complete o cadastro da pessoa e gere de novo.');
    if (typeof input.payer.name !== 'string' || input.payer.name.trim().length === 0) throw rejected('O parceiro exige o nome do pagador.');
    const termsBody = this.termsBody(input.terms, dueDate);
    const description = input.description.slice(0, MAX_DESCRIPTION);

    return this.withDeadline(async (deadline) => {
      let payment = await this.findChargeByReference(input.chargeId, deadline);
      if (payment) {
        if (decimalToCents(payment.value) !== input.amountCents || payment.billingType !== billingType) {
          throw rejected('Esta cobrança já foi registrada no parceiro com outro valor ou forma. Nada foi criado; gere uma cobrança nova.');
        }
      } else {
        const customer = await this.ensureCustomer(input, document, deadline);
        const created = await this.call('POST', '/v3/payments', deadline, {
          body: {
            customer,
            billingType,
            value: centsToDecimal(input.amountCents),
            dueDate,
            description,
            externalReference: input.chargeId,
            ...termsBody,
          },
        });
        if (!isRecord(created)) throw invalidResponse();
        payment = created;
      }
      return this.describeCharge(payment, billingType, deadline);
    });
  }

  async getCharge(providerChargeId: string): Promise<ProviderCharge> {
    const id = this.resourceId(providerChargeId);
    return this.withDeadline(async (deadline) => {
      const payment = await this.call('GET', `/v3/payments/${encodeURIComponent(id)}`, deadline);
      if (!isRecord(payment)) throw invalidResponse();
      return this.mapCharge(payment);
    });
  }

  async findCharge(chargeId: string): Promise<ProviderCharge | null> {
    return this.withDeadline(async (deadline) => {
      const payment = await this.findChargeByReference(chargeId, deadline);
      return payment && this.describeCharge(payment, payment.billingType === 'PIX' ? 'PIX' : 'BOLETO', deadline);
    });
  }

  async findCharges(chargeId: string): Promise<ProviderCharge[]> {
    return this.withDeadline(async (deadline) => {
      const { items, more } = await this.paymentsByReference(chargeId, deadline, LOOKUP_PAGE_LIMIT);
      // Lista cortada não serve para dizer que alguma sumiu.
      if (more) throw invalidResponse();
      return items.map((payment) => this.mapCharge(payment));
    });
  }

  async cancelCharge(providerChargeId: string): Promise<void> {
    const id = this.resourceId(providerChargeId);
    await this.withDeadline(async (deadline) => {
      const result = await this.call('DELETE', `/v3/payments/${encodeURIComponent(id)}`, deadline);
      if (!isRecord(result) || result.deleted !== true) throw invalidResponse();
    });
  }

  // ---------------------------------------------------------------- pagamentos

  async payBoleto(input: { paymentId: string; linhaDigitavel: string; amountCents: number; scheduledFor: string; description: string } & PartnerPaymentAttempt): Promise<PartnerPaymentResult> {
    this.assertPaymentInput(input);
    const linha = normalizeLinhaDigitavel(input.linhaDigitavel);
    if (!isValidLinhaDigitavel(linha)) throw rejected('Linha digitável inválida. Confira os números do boleto.');
    const embedded = boletoAmountCents(linha);
    if (embedded !== null && embedded !== input.amountCents) throw rejected('O valor aprovado é diferente do valor impresso no boleto. Nada foi pago; revise o lote.');

    return this.withDeadline(async (deadline) => {
      const existing = input.firstAttempt === true ? null : await this.findByReference('/v3/bill', input.paymentId, deadline, input.createdOn);
      if (existing) {
        const found = this.billResult(existing);
        const sameLine = typeof existing.identificationField === 'string' && normalizeLinhaDigitavel(existing.identificationField) === linha;
        if (sameLine && decimalToCents(existing.value) === input.amountCents) return found;
        // Mesma regra do pagamento novo: o que está no parceiro não é o que foi aprovado → cancela e recusa.
        return this.refuseDivergentPayment(found, deadline, 'Já existe no parceiro um pagamento com este identificador e outro valor ou outra linha digitável.');
      }
      const created = await this.call('POST', '/v3/bill', deadline, {
        body: {
          identificationField: linha,
          scheduleDate: input.scheduledFor,
          description: input.description.slice(0, MAX_DESCRIPTION),
          externalReference: input.paymentId,
          ...(embedded === null ? { value: centsToDecimal(input.amountCents) } : {}),
        },
      });
      if (!isRecord(created)) throw invalidResponse();
      const result = this.billResult(created);
      if (decimalToCents(created.value) !== input.amountCents) {
        // Juros/multa do banco emissor mudaram o valor: dinheiro não sai acima do aprovado.
        return this.refuseDivergentPayment(result, deadline, 'O parceiro calculou um valor diferente do aprovado (juros ou multa do boleto).');
      }
      return result;
    });
  }

  async payPix(input: { paymentId: string; pixKey: string; amountCents: number; scheduledFor: string; description: string } & PartnerPaymentAttempt): Promise<PartnerPaymentResult> {
    this.assertPaymentInput(input);
    const key = detectPixKey(input.pixKey);
    if (!key) throw rejected('Chave Pix inválida. Confira a chave do favorecido.');

    return this.withDeadline(async (deadline) => {
      const existing = input.firstAttempt === true ? null : await this.findByReference('/v3/transfers', input.paymentId, deadline, input.createdOn);
      if (existing) {
        const found = this.transferResult(existing);
        if (decimalToCents(existing.value) === input.amountCents) return found;
        return this.refuseDivergentPayment(found, deadline, 'Já existe no parceiro um Pix com este identificador e outro valor.');
      }
      const immediate = input.scheduledFor <= businessToday(this.now(), input.timeZone);
      const created = await this.call('POST', '/v3/transfers', deadline, {
        body: {
          value: centsToDecimal(input.amountCents),
          operationType: 'PIX',
          pixAddressKey: key.normalized,
          pixAddressKeyType: PIX_KEY_TYPE[key.kind],
          description: input.description.slice(0, MAX_DESCRIPTION),
          ...(immediate ? {} : { scheduleDate: input.scheduledFor }),
          externalReference: input.paymentId,
        },
      });
      if (!isRecord(created)) throw invalidResponse();
      const result = this.transferResult(created);
      if (decimalToCents(created.value) !== input.amountCents) {
        return this.refuseDivergentPayment(result, deadline, 'O parceiro registrou o Pix com valor diferente do aprovado.');
      }
      return result;
    });
  }

  async cancelPayment(providerPaymentId: string): Promise<void> {
    const [kind, ...rest] = typeof providerPaymentId === 'string' ? providerPaymentId.split(':') : [];
    const id = this.resourceId(rest.join(':'));
    if (kind !== 'bill' && kind !== 'transfer') throw rejected('Pagamento desconhecido para o parceiro.');
    await this.withDeadline(async (deadline) => {
      const result = kind === 'bill'
        ? await this.call('POST', `/v3/bill/${encodeURIComponent(id)}/cancel`, deadline, { body: {} })
        : await this.call('DELETE', `/v3/transfers/${encodeURIComponent(id)}/cancel`, deadline);
      if (!isRecord(result)) throw invalidResponse();
      // Lote 21 (DeepSeek): só vale como cancelado o que o parceiro devolve CANCELLED; 2xx com o pagamento ainda
      // pendente liberaria a parcela e o parceiro pagaria no dia.
      if (result.status !== 'CANCELLED') {
        throw cancelUnconfirmed('O parceiro respondeu ao pedido de cancelamento, mas o pagamento não aparece cancelado lá. Confira no parceiro antes de qualquer nova tentativa.');
      }
    });
  }

  /**
   * F3-FIX3 (E8): estado atual do pagamento, SÓ LEITURA — GET /v3/bill/{id} ("Recuperar um único pagamento de
   * conta") ou GET /v3/transfers/{id} ("Recuperar uma única transferência"); cópia das páginas em
   * evidencias/F03/E3/doc-asaas/ref_recuperar-*.md. Dia do pagamento: `paymentDate` (conta) ou `effectiveDate`
   * (transferência), quando vêm como AAAA-MM-DD.
   */
  async getPayment(providerPaymentId: string): Promise<PartnerPaymentLookup> {
    const [kind, ...rest] = typeof providerPaymentId === 'string' ? providerPaymentId.split(':') : [];
    const id = this.resourceId(rest.join(':'));
    if (kind !== 'bill' && kind !== 'transfer') throw rejected('Pagamento desconhecido para o parceiro.');
    return this.withDeadline(async (deadline) => {
      const found = await this.call('GET', `/v3/${kind === 'bill' ? 'bill' : 'transfers'}/${encodeURIComponent(id)}`, deadline);
      if (!isRecord(found)) throw invalidResponse();
      const result = kind === 'bill' ? this.billResult(found) : this.transferResult(found);
      if (result.providerPaymentId !== providerPaymentId) throw invalidResponse();
      const day = kind === 'bill' ? found.paymentDate : found.effectiveDate;
      const paidOn = result.status === 'pago' && typeof day === 'string' ? /^(\d{4}-\d{2}-\d{2})/u.exec(day)?.[1] : undefined;
      return paidOn && isValidDate(paidOn) ? { ...result, paidOn } : result;
    });
  }

  async listDdaBoletos(input: { since: string }): Promise<PartnerDdaBoleto[]> {
    if (!this.dda) {
      throw error('PAYMENT_PROVIDER_NOT_CONFIGURED', 503, 'O DDA não está disponível pela API do Asaas. Pronto, aguardando a fonte de DDA (Super DDA do Polp) e a credencial.');
    }
    if (!isValidDate(input.since)) throw rejected('Data inicial do DDA inválida (AAAA-MM-DD).');
    const source = this.dda;
    return this.withDeadline((deadline) => source.list({ since: input.since, signal: deadline.signal }).catch((caught: unknown) => {
      if (caught instanceof PaymentProviderError) throw caught;
      if (deadline.timedOut()) throw timeoutError();
      throw unavailableError();
    }));
  }

  // ---------------------------------------------------------------- webhook

  verifyWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): PaymentWebhookEvent[] {
    const received = header(headers, ASAAS_WEBHOOK_TOKEN_HEADER);
    if (this.webhookToken.length === 0 || typeof received !== 'string' || !constantTimeEqual(received, this.webhookToken)) throw signatureInvalid();
    if (!Buffer.isBuffer(rawBody) || rawBody.length > PARTNER_WEBHOOK_MAX_BYTES) throw invalidWebhook();
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw invalidWebhook();
    }
    if (!isRecord(body) || typeof body.id !== 'string' || body.id.length === 0 || body.id.length > 300 || typeof body.event !== 'string') throw invalidWebhook();
    const eventId = body.id;
    const occurredAt = typeof body.dateCreated === 'string' && body.dateCreated.length > 0 ? body.dateCreated : null;
    const event = body.event;

    if (event.startsWith('PAYMENT_')) {
      const payment = body.payment;
      if (!isRecord(payment) || typeof payment.id !== 'string' || payment.id.length === 0) throw invalidWebhook();
      if (event === 'PAYMENT_RECEIVED') {
        const paidCents = decimalToCents(payment.value);
        const paidAt = [payment.clientPaymentDate, payment.paymentDate].find((value) => typeof value === 'string' && value.length > 0) as string | undefined;
        if (paidCents === null || !paidAt) throw invalidWebhook();
        return [{ eventId, type: 'charge.paid', providerChargeId: payment.id, ...referenceOf(payment), paidCents, paidAt }];
      }
      const type = event === 'PAYMENT_DELETED' ? 'charge.cancelled'
        : event === 'PAYMENT_REFUNDED' ? 'charge.refunded'
          : event === 'PAYMENT_BANK_SLIP_CANCELLED' ? 'charge.expired'
            : null;
      if (type === null) return [];
      if (!occurredAt) throw invalidWebhook();
      return [{ eventId, type, providerChargeId: payment.id, ...referenceOf(payment), occurredAt }];
    }

    if (event.startsWith('BILL_') || event.startsWith('TRANSFER_')) {
      const isBill = event.startsWith('BILL_');
      const resource = isBill ? body.bill : body.transfer;
      if (!isRecord(resource) || typeof resource.id !== 'string' || resource.id.length === 0) throw invalidWebhook();
      const providerPaymentId = `${isBill ? 'bill' : 'transfer'}:${resource.id}`;
      const executed = event === 'BILL_PAID' || event === 'TRANSFER_DONE';
      const failed = ['BILL_FAILED', 'BILL_CANCELLED', 'BILL_REFUNDED', 'TRANSFER_FAILED', 'TRANSFER_CANCELLED'].includes(event);
      if (!executed && !failed) return [];
      if (!occurredAt) throw invalidWebhook();
      if (executed) return [{ eventId, type: 'payment.executed', providerPaymentId, occurredAt }];
      return [{ eventId, type: 'payment.failed', providerPaymentId, occurredAt, failureReason: failureReasonOf(event, resource) }];
    }
    return [];
  }

  // ---------------------------------------------------------------- saúde

  async healthCheck(): Promise<ProviderHealth> {
    const started = Date.now();
    const checkedAt = this.now().toISOString();
    try {
      await this.withDeadline(async (deadline) => {
        const balance = await this.call('GET', '/v3/finance/balance', deadline);
        if (!isRecord(balance) || typeof balance.balance !== 'number') throw invalidResponse();
      });
      return { status: 'ok', checkedAt, latencyMs: Date.now() - started, message: 'O parceiro de cobrança respondeu normalmente.' };
    } catch (caught) {
      const latencyMs = Date.now() - started;
      if (caught instanceof PaymentProviderError && caught.code === 'PAYMENT_PROVIDER_AUTH') {
        return { status: 'falha', checkedAt, latencyMs, message: 'O parceiro recusou a chave de API. Confira a conexão em Configurações > Integrações.' };
      }
      if (caught instanceof PaymentProviderError && caught.code === 'PAYMENT_PROVIDER_TIMEOUT') {
        return { status: 'degradado', checkedAt, latencyMs, message: 'O parceiro demorou demais para responder.' };
      }
      return { status: 'falha', checkedAt, latencyMs, message: 'O parceiro de cobrança não respondeu como esperado.' };
    }
  }

  // ---------------------------------------------------------------- internos

  private termsBody(terms: ChargeTerms, dueDate: string): Json {
    assertBp(terms.fineBp);
    assertBp(terms.interestMonthlyBp);
    if (!Number.isSafeInteger(terms.graceDays) || terms.graceDays !== 0) {
      throw rejected('O parceiro não aceita carência de multa. Use carência 0 para cobrar por boleto ou Pix do parceiro.');
    }
    // Multa e juros sempre explícitos (mesmo 0): sem eles o parceiro aplicaria a configuração da conta.
    const body: Json = { fine: { value: bpToPercent(terms.fineBp), type: 'PERCENTAGE' }, interest: { value: bpToPercent(terms.interestMonthlyBp) } };
    if (terms.discountCents !== 0) {
      if (!Number.isSafeInteger(terms.discountCents) || terms.discountCents < 0) throw rejected('Desconto inválido.');
      if (terms.discountUntil !== null) {
        if (!isValidDate(terms.discountUntil)) throw rejected('Data limite do desconto inválida.');
        const days = daysBetween(terms.discountUntil, dueDate);
        if (days < 0) throw rejected('O parceiro só aceita desconto até o vencimento. Ajuste a data limite do desconto.');
        body.discount = { value: centsToDecimal(terms.discountCents), dueDateLimitDays: days, type: 'FIXED' };
      }
    }
    return body;
  }

  private async ensureCustomer(input: CreateChargeInput, document: string, deadline: Deadline): Promise<string> {
    const found = await this.call('GET', '/v3/customers', deadline, { query: { cpfCnpj: document, limit: '10' } });
    if (!isRecord(found) || !Array.isArray(found.data)) throw invalidResponse();
    const existing = found.data.find((item) => isRecord(item) && item.deleted !== true && typeof item.id === 'string');
    if (isRecord(existing)) return existing.id as string;
    const address = input.payer.address;
    const created = await this.call('POST', '/v3/customers', deadline, {
      body: {
        name: input.payer.name.trim().slice(0, 200),
        cpfCnpj: document,
        ...(input.payer.email ? { email: input.payer.email } : {}),
        ...(address ? {
          address: address.street,
          addressNumber: address.number,
          province: address.district,
          postalCode: address.cep.replace(/\D/gu, ''),
        } : {}),
        // A régua do DZ23 avisa o cliente (horário, opção de não receber); o parceiro não manda lembrete próprio.
        notificationDisabled: true,
      },
    });
    if (!isRecord(created) || typeof created.id !== 'string' || created.id.length === 0) throw invalidResponse();
    return created.id;
  }

  private async findChargeByReference(reference: string, deadline: Deadline): Promise<Json | null> {
    return (await this.paymentsByReference(reference, deadline, 10)).items[0] ?? null;
  }

  private async paymentsByReference(reference: string, deadline: Deadline, limit: number): Promise<{ items: Json[]; more: boolean }> {
    const found = await this.call('GET', '/v3/payments', deadline, { query: { externalReference: reference, limit: String(limit) } });
    if (!isRecord(found) || !Array.isArray(found.data)) throw invalidResponse();
    return { items: found.data.filter((item): item is Json => isRecord(item) && item.externalReference === reference && item.deleted !== true), more: found.hasMore === true };
  }

  /**
   * Pague contas e transferências não filtram por externalReference (documentação guardada na E3:
   * `GET /v3/bill` só aceita offset/limit/status; `GET /v3/transfers` aceita datas e tipo): varredura limitada a
   * 5 páginas. F3-E8 (obrigação do ledger): `null` só quando a lista ACABOU sem achar (pode criar). Se a 5ª página
   * ainda tem mais (`hasMore`), a busca é INCONCLUSIVA — nunca `null`, que levaria a um POST e a um possível
   * pagamento em dobro: recusa com PAYMENT_CANCEL_UNCONFIRMED ("precisa de humano"; a E8 para o lote).
   * F3-FIX6: a busca só roda na REPETIÇÃO (`firstAttempt` não é `true`); nas transferências ela olha só o que foi
   * criado desde a véspera do dia em que o item nasceu (`dateCreated[ge]`), sem depender do histórico inteiro.
   */
  private async findByReference(path: '/v3/bill' | '/v3/transfers', reference: string, deadline: Deadline, createdOn?: string): Promise<Json | null> {
    const since = path === '/v3/transfers' && createdOn !== undefined && isValidDate(createdOn)
      ? new Date(Date.parse(`${createdOn}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10) : null;
    for (let page = 0; page < MAX_LOOKUP_PAGES; page += 1) {
      const found = await this.call('GET', path, deadline, { query: { offset: String(page * LOOKUP_PAGE_LIMIT), limit: String(LOOKUP_PAGE_LIMIT),
        ...(since ? { 'dateCreated[ge]': since } : {}) } });
      if (!isRecord(found) || !Array.isArray(found.data)) throw invalidResponse();
      // Registro CANCELADO não é "o pagamento já feito": a nova tentativa segue e cria outro (nunca trava o retry).
      const match = found.data.find((item) => isRecord(item) && item.externalReference === reference && item.status !== 'CANCELLED');
      if (isRecord(match)) return match;
      if (found.hasMore !== true) return null;
    }
    throw cancelUnconfirmed('O DZ23 não conseguiu conferir no parceiro se este pagamento já existe (histórico de pagamentos longo demais para a busca). '
      + 'Nada novo foi enviado. Confira no parceiro se o pagamento já foi agendado antes de qualquer nova tentativa.');
  }

  private async describeCharge(payment: Json, billingType: 'BOLETO' | 'PIX', deadline: Deadline): Promise<ProviderCharge> {
    const charge = this.mapCharge(payment);
    if (charge.status !== 'ativa') return charge;
    const id = encodeURIComponent(charge.providerChargeId);
    if (billingType === 'BOLETO') {
      const field = await this.call('GET', `/v3/payments/${id}/identificationField`, deadline);
      if (!isRecord(field) || typeof field.identificationField !== 'string') throw invalidResponse();
      const linha = normalizeLinhaDigitavel(field.identificationField);
      if (!isValidLinhaDigitavel(linha) || boletoAmountCents(linha) !== decimalToCents(payment.value)) throw invalidResponse();
      charge.linhaDigitavel = linha;
      if (typeof field.barCode === 'string' && /^\d{44}$/u.test(field.barCode)) charge.barcode = field.barCode;
    }
    let qr: unknown = null;
    try {
      qr = await this.call('GET', `/v3/payments/${id}/pixQrCode`, deadline);
    } catch (caught) {
      // Boleto híbrido já criado no parceiro: sem QR ele segue valendo como boleto puro (campo do Pix vazio);
      // uma nova tentativa acha a mesma cobrança e busca o QR de novo. Cobrança só Pix sem QR não tem como pagar.
      if (billingType === 'PIX' || !(caught instanceof PaymentProviderError)) throw caught;
    }
    if (!isRecord(qr) || typeof qr.payload !== 'string' || !isValidBrCode(qr.payload)) {
      if (billingType === 'PIX') throw invalidResponse();
      return charge;
    }
    charge.pixCopiaECola = qr.payload;
    if (typeof qr.expirationDate === 'string' && qr.expirationDate.length > 0) charge.expiresAt = qr.expirationDate;
    return charge;
  }

  private mapCharge(payment: Json): ProviderCharge {
    if (typeof payment.id !== 'string' || payment.id.length === 0) throw invalidResponse();
    if (payment.deleted === true) return { providerChargeId: payment.id, status: 'cancelada', ...referenceOf(payment) };
    const status = typeof payment.status === 'string' ? PAYMENT_STATUS[payment.status] : undefined;
    if (!status) throw invalidResponse();
    const charge: ProviderCharge = { providerChargeId: payment.id, status, ...referenceOf(payment) };
    const amountCents = decimalToCents(payment.value);
    // Depois de paga, `value` pode ser o recebido: só a que está em aberto diz o valor cobrado.
    if (status === 'ativa' && amountCents !== null) charge.amountCents = amountCents;
    if (status === 'paga') {
      const paidCents = decimalToCents(payment.value);
      if (paidCents === null) throw invalidResponse();
      charge.paidCents = paidCents;
      // F3-TARIFA: `netValue` = valor líquido depois da tarifa do Asaas. Ausente ou inválido → sem líquido (nada de tarifa
      // inventada); o serviço do aviso confere de novo (0 ≤ líquido ≤ bruto).
      const netCents = payment.netValue === undefined || payment.netValue === null ? null : decimalToCents(payment.netValue);
      if (netCents !== null) charge.netCents = netCents;
      const paidAt = [payment.clientPaymentDate, payment.paymentDate].find((value) => typeof value === 'string' && value.length > 0);
      if (typeof paidAt === 'string') charge.paidAt = paidAt;
    }
    return charge;
  }

  private billResult(bill: Json): PartnerPaymentResult {
    if (typeof bill.id !== 'string' || bill.id.length === 0) throw invalidResponse();
    const status = typeof bill.status === 'string' ? BILL_STATUS[bill.status] : undefined;
    if (!status) throw invalidResponse();
    return { providerPaymentId: `bill:${bill.id}`, status };
  }

  private transferResult(transfer: Json): PartnerPaymentResult {
    if (typeof transfer.id !== 'string' || transfer.id.length === 0) throw invalidResponse();
    const status = typeof transfer.status === 'string' ? TRANSFER_STATUS[transfer.status] : undefined;
    if (!status) throw invalidResponse();
    return { providerPaymentId: `transfer:${transfer.id}`, status };
  }

  /**
   * Pagamento no parceiro diverge do aprovado: nunca devolve sucesso. Já falhou/cancelado → recusa; já pago →
   * inconclusivo (o dinheiro saiu); agendado → cancela e só diz "cancelado" se o parceiro confirmar o
   * cancelamento; qualquer falha ou resposta fora do contrato → inconclusivo (PAYMENT_CANCEL_UNCONFIRMED).
   */
  private async refuseDivergentPayment(found: PartnerPaymentResult, deadline: Deadline, reason: string): Promise<never> {
    if (found.status === 'falhou') throw rejected(`${reason} Ele já está cancelado ou falhou no parceiro; nada foi pago. Aprove o novo valor.`);
    if (found.status === 'pago') {
      throw cancelUnconfirmed(`${reason} Ele já foi executado no parceiro. Confira o pagamento com o parceiro antes de qualquer nova tentativa.`);
    }
    const [kind, ...rest] = found.providerPaymentId.split(':');
    const id = encodeURIComponent(this.resourceId(rest.join(':')));
    let cancelled: unknown;
    try {
      cancelled = kind === 'bill'
        ? await this.call('POST', `/v3/bill/${id}/cancel`, deadline, { body: {} })
        : await this.call('DELETE', `/v3/transfers/${id}/cancel`, deadline);
    } catch {
      cancelled = null;
    }
    if (!isRecord(cancelled) || cancelled.status !== 'CANCELLED') {
      throw cancelUnconfirmed(`${reason} O DZ23 pediu o cancelamento, mas o parceiro não confirmou: o pagamento pode continuar agendado. Confira no parceiro antes de qualquer nova tentativa.`);
    }
    throw rejected(`${reason} O pagamento foi cancelado no parceiro; aprove o novo valor.`);
  }

  private assertPaymentInput(input: { paymentId: string; amountCents: number; scheduledFor: string; description: string }): void {
    if (typeof input.paymentId !== 'string' || input.paymentId.length < 8 || input.paymentId.length > 100) throw rejected('Identificador do pagamento inválido.');
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0 || input.amountCents > MAX_BOLETO_CENTS) throw rejected('Valor do pagamento inválido.');
    if (!isValidDate(input.scheduledFor)) throw rejected('Data do pagamento inválida (AAAA-MM-DD).');
    if (typeof input.description !== 'string') throw rejected('Descrição do pagamento inválida.');
  }

  private resourceId(value: string): string {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/u.test(value)) throw rejected('Identificador do parceiro inválido.');
    return value;
  }

  private async withDeadline<T>(work: (deadline: Deadline) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      return await work({ signal: controller.signal, timedOut: () => timedOut });
    } finally {
      clearTimeout(timer);
    }
  }

  private async call(method: 'GET' | 'POST' | 'DELETE', path: string, deadline: Deadline, options: { query?: Record<string, string>; body?: unknown } = {}): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [name, value] of Object.entries(options.query ?? {})) url.searchParams.set(name, value);
    const headers: Record<string, string> = { access_token: this.apiKey, 'user-agent': this.userAgent, accept: 'application/json' };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const request: RequestInit = {
      method,
      headers,
      redirect: 'error',
      signal: deadline.signal,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    };
    let response: Response;
    try {
      response = this.network === 'public'
        ? await fetchPinnedPublicUrl(url, request, this.fetchImpl)
        : await (this.fetchImpl ?? globalThis.fetch)(url, request);
    } catch {
      if (deadline.timedOut()) throw timeoutError();
      throw unavailableError();
    }

    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw invalidResponse();
    }
    let raw: string;
    try {
      raw = await readBodyWithLimit(response);
    } catch (caught) {
      if (caught instanceof ResponseTooLargeError) throw invalidResponse();
      if (deadline.timedOut()) throw timeoutError();
      throw unavailableError();
    }
    let parsed: unknown = null;
    if (raw.length > 0) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        if (response.ok) throw invalidResponse();
      }
    }
    if (response.ok) return parsed;
    const providerMessage = providerMessageOf(parsed);
    if (response.status === 401 || response.status === 403) throw authError();
    if (response.status === 404) throw rejected('O parceiro não encontrou o registro pedido.', providerMessage, 404);
    if (response.status === 400 || response.status === 409 || response.status === 422) {
      throw rejected('O parceiro recusou o pedido. Confira os dados e tente de novo.', providerMessage);
    }
    throw unavailableError();
  }
}

function failureReasonOf(event: string, resource: Json): string {
  if (event.endsWith('_CANCELLED')) return 'Cancelado no parceiro.';
  if (event === 'BILL_REFUNDED') return 'Estornado pelo parceiro.';
  const reasons = Array.isArray(resource.failReasons)
    ? resource.failReasons.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : typeof resource.failReason === 'string' && resource.failReason.length > 0 ? [resource.failReason] : [];
  return reasons.length > 0 ? reasons.join('; ').slice(0, 300) : 'O parceiro não informou o motivo.';
}
