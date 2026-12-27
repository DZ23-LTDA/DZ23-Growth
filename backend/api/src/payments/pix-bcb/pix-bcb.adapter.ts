/**
 * F3-E2: adaptador `pix_bcb` — Pix pelo padrão da API Pix do Banco Central.
 *
 * Especificação: API Pix v2.10.0 (https://github.com/bacen/pix-api/blob/2.10.0/openapi.yaml), conferida
 * em 2026-12-02 (evidencias/F03/E2/00-contrato-api-pix.md). Um adaptador serve a qualquer PSP
 * homologado: a raiz da API, o endpoint OAuth, o certificado e a chave Pix vêm da conexão cifrada
 * da empresa (`integration_connections`, provedor `pix_bcb`).
 *
 *   OAuth2 client credentials + mTLS (certificado PFX do PSP)      POST {tokenUrl}
 *   Pix imediato                       PUT    /v2/cob/{txid}        (calendario.expiracao)
 *   Pix com vencimento                 PUT    /v2/cobv/{txid}       (dataDeVencimento, multa, juros, desconto)
 *   Consulta / cancelamento            GET|PATCH /v2/cob|cobv/{txid}  (status REMOVIDA_PELO_USUARIO_RECEBEDOR)
 *   Pix Automático                     POST /v2/locrec, POST /v2/rec, POST /v2/solicrec, PATCH /v2/rec/{idRec},
 *                                      PUT /v2/cobr/{txid} (entre 10 e 2 dias antes do vencimento)
 *   Webhooks                           PUT /v2/webhook/{chave}, /v2/webhookrec, /v2/webhookcobr
 *                                      callbacks {webhookUrl}/pix, /rec e /cobr
 *
 * O padrão NÃO assina o corpo do webhook (a autenticidade vem do mTLS no PSP). Por isso
 * `verifyWebhook` só valida o formato; a rota (E5) exige token secreto no caminho e confirma com
 * `getCharge` antes de dar baixa.
 *
 * Rede: `psp` (produção) só https, só endereço público fixado na resolução e sempre com certificado
 * do cliente; `loopback` (simulador local, nunca em produção) só 127.0.0.1/localhost/::1, sem mTLS.
 * Dinheiro sempre em centavos inteiros; o texto da API (`"123.45"`) nunca passa por float.
 */
import type { LookupFunction } from 'node:net';

import { Agent, fetch as undiciFetch } from 'undici';
import type { RequestInit as UndiciRequestInit } from 'undici';

import { assertSafeCents } from '../../../../shared/src/money.js';
import { businessToday, type ChargeTerms } from '../../../../shared/src/finance.js';
import { buildTxid, crc16Ccitt, detectPixKey, isValidTxid } from '../../../../shared/src/pix.js';
import type { ProviderHealth } from '../../integrations/provider-health.types.js';
import { assertSafeIntegrationBaseUrl } from '../../integration-connections/integration-base-url.security.js';
import { resolvePublicAddresses, selectPreferredPublicAddress } from '../../security/public-network-fetch.js';
import {
  PaymentProviderError,
  type ChargeKind,
  type ChargePayer,
  type CreateChargeInput,
  type PaymentProvider,
  type PaymentWebhookEvent,
  type PixAutomaticoProvider,
  type ProviderCharge,
} from '../payment-provider.port.js';
import type {
  PixApiProblem,
  PixCobRRequest,
  PixCobRequest,
  PixCobvRequest,
  PixCobvValor,
  PixDevedor,
  PixPeriodicidade,
  PixReceiverAccount,
  PixRecRequest,
  PixSolicRecRequest,
  PixSolicRecStatus,
} from './pix-bcb.types.js';

export const PIX_BCB_SPEC_VERSION = '2.10.0';
export const PIX_BCB_SPEC_URL = 'https://github.com/bacen/pix-api/blob/2.10.0/openapi.yaml';
export const PIX_BCB_TIMEOUT_MS = 8_000;
/** Corpo bruto máximo do webhook (regra global da F3). */
export const PIX_WEBHOOK_MAX_BYTES = 256 * 1024;
/** Pix imediato sem prazo informado vale 1 dia. */
export const PIX_COB_DEFAULT_EXPIRATION_SECONDS = 86_400;
/** Dias em que a cobrança com vencimento ainda pode ser paga depois do vencimento (padrão da especificação). */
export const PIX_COBV_VALIDITY_DAYS = 30;
/** Pix Automático: a cobrança da recorrência é agendada entre 10 e 2 dias corridos antes do vencimento. */
export const PIX_AUTOMATICO_MIN_DAYS_BEFORE = 2;
export const PIX_AUTOMATICO_MAX_DAYS_BEFORE = 10;
/** Acima disso o teste de saúde fica "degradado". */
const HEALTH_DEGRADED_MS = 3_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const TOKEN_SAFETY_MS = 60_000;
const OAUTH_SCOPES = [
  'cob.write', 'cob.read', 'cobv.write', 'cobv.read',
  'rec.write', 'rec.read', 'solicrec.write', 'solicrec.read', 'cobr.write', 'cobr.read',
  'payloadlocationrec.write', 'payloadlocationrec.read',
  'webhook.write', 'webhook.read', 'webhookrec.write', 'webhookrec.read', 'webhookcobr.write', 'webhookcobr.read',
].join(' ');
const VALOR_PATTERN = /^(\d{1,10})\.(\d{2})$/u;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const END_TO_END_PATTERN = /^[a-zA-Z0-9]{32}$/u;
const REC_ID_PATTERN = /^[a-zA-Z0-9]{2,35}$/u;
const CPF_PATTERN = /^\d{11}$/u;
const CNPJ_PATTERN = /^[0-9A-Z]{14}$/u;
const ISPB_PATTERN = /^[0-9A-Z]{8}$/u;

const PERIODICIDADE: Readonly<Record<'mensal' | 'semanal' | 'trimestral' | 'semestral' | 'anual', PixPeriodicidade>> = {
  semanal: 'SEMANAL',
  mensal: 'MENSAL',
  trimestral: 'TRIMESTRAL',
  semestral: 'SEMESTRAL',
  anual: 'ANUAL',
};

export type PixBcbNetwork = 'psp' | 'loopback';

export interface PixBcbAdapterOptions {
  network: PixBcbNetwork;
  /** Raiz da API Pix do PSP, sem `/v2`. */
  baseUrl: string;
  /** Endpoint OAuth2; padrão `{baseUrl}/oauth/token`. Só na mesma origem da `baseUrl` (senão `PIX_TOKEN_URL_ORIGIN_MISMATCH`). */
  tokenUrl?: string;
  clientId: string;
  clientSecret: string;
  /** Obrigatório na rede `psp` (mTLS). */
  certificatePfx?: Buffer;
  certificatePassphrase?: string | null;
  pixKey: string;
  merchantName: string;
  merchantCity: string;
  receiverAccount?: PixReceiverAccount;
  timeoutMs?: number;
  /** Relógio injetável (teste); "hoje" é o dia em São Paulo. */
  now?: () => Date;
}

type HttpResult = { status: number; body: unknown };
type ApiPath = string;

// ---------------------------------------------------------------- conversões puras

function rejected(message: string, providerMessage?: string, statusCode = 422): PaymentProviderError {
  return new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', statusCode, message, providerMessage);
}

/** Centavos inteiros positivos → `"123.45"`. */
export function centsToValor(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents <= 0) throw rejected('Valor da cobrança inválido: use centavos inteiros maiores que zero.');
  assertSafeCents(cents);
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

/** `"123.45"` → 12345; formato fora do padrão da API → null. */
export function valorToCents(valor: unknown): number | null {
  if (typeof valor !== 'string') return null;
  const match = VALOR_PATTERN.exec(valor);
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number(match[2]);
  return Number.isSafeInteger(cents) ? cents : null;
}

/** Pontos-base → percentual com 2 casas (200 → `"2.00"`). */
export function bpToPercentText(bp: number): string {
  if (!Number.isSafeInteger(bp) || bp < 0) throw rejected('Percentual de multa ou juros inválido.');
  return `${Math.floor(bp / 100)}.${String(bp % 100).padStart(2, '0')}`;
}

/**
 * `ChargeTerms` → `valor` do `cobv`: multa percentual (modalidade 2), juros percentual ao mês em dias
 * corridos (modalidade 3, igual ao `proRataInterest` do DZ23) e desconto de valor fixo até a data
 * (modalidade 1). A carência da multa não tem campo no padrão: recusa em vez de cobrar multa antes do
 * combinado.
 */
export function chargeTermsToCobvValor(amountCents: number, terms: ChargeTerms): PixCobvValor {
  const original = centsToValor(amountCents);
  if (!Number.isSafeInteger(terms.graceDays) || terms.graceDays !== 0) {
    throw rejected('O Pix com vencimento não tem carência de multa no padrão do Banco Central. Use carência zero ou cobre por boleto.');
  }
  const valor: PixCobvValor = { original };
  if (terms.fineBp > 0) valor.multa = { modalidade: 2, valorPerc: bpToPercentText(terms.fineBp) };
  if (terms.interestMonthlyBp > 0) valor.juros = { modalidade: 3, valorPerc: bpToPercentText(terms.interestMonthlyBp) };
  if (!Number.isSafeInteger(terms.discountCents) || terms.discountCents < 0) throw rejected('Desconto inválido.');
  if (terms.discountCents > 0) {
    if (terms.discountUntil === null || !isIsoDate(terms.discountUntil)) {
      throw rejected('Desconto no Pix com vencimento precisa de data limite (AAAA-MM-DD).');
    }
    if (terms.discountCents >= amountCents) throw rejected('O desconto não pode ser igual ou maior que o valor da cobrança.');
    valor.desconto = { modalidade: 1, descontoDataFixa: [{ data: terms.discountUntil, valorPerc: centsToValor(terms.discountCents) }] };
  }
  return valor;
}

function isIsoDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function daysBetween(from: string, to: string): number {
  const toTime = (value: string) => {
    const [year, month, day] = value.split('-').map(Number) as [number, number, number];
    return Date.UTC(year, month - 1, day);
  };
  return Math.round((toTime(to) - toTime(from)) / 86_400_000);
}

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** Recusa (sem chamar o PSP) a cobrança do Pix Automático fora de 10 a 2 dias corridos antes do vencimento. */
export function assertPixAutomaticoWindow(dueDate: string, now: Date = new Date(), timeZone?: string): void {
  if (typeof dueDate !== 'string' || !isIsoDate(dueDate)) throw rejected('Vencimento inválido: use AAAA-MM-DD.');
  // F4-H5 (F3 B1): os dias até o vencimento contam do "hoje" da EMPRESA (fuso dela; ausente → São Paulo).
  const days = daysBetween(businessToday(now, timeZone), dueDate);
  if (days < PIX_AUTOMATICO_MIN_DAYS_BEFORE || days > PIX_AUTOMATICO_MAX_DAYS_BEFORE) {
    throw new PaymentProviderError(
      'PIX_AUTOMATICO_WINDOW',
      422,
      `A cobrança do Pix Automático só pode ser agendada entre ${PIX_AUTOMATICO_MAX_DAYS_BEFORE} e ${PIX_AUTOMATICO_MIN_DAYS_BEFORE} dias antes do vencimento (faltam ${days}). O agendamento fica para a data certa.`,
    );
  }
}

// ---------------------------------------------------------------- BR Code (EMV)

function tlv(id: string, value: string): string {
  if (value.length > 99) throw new Error('PIX_BRCODE_FIELD_TOO_LONG');
  return `${id}${String(value.length).padStart(2, '0')}${value}`;
}

function emvText(value: string, max: number): string {
  const ascii = value.normalize('NFD').replace(/[̀-ͯ]/gu, '').toUpperCase().replace(/[^A-Z0-9 ]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return (ascii.length > 0 ? ascii : 'NAO INFORMADO').slice(0, max).trim();
}

function withoutScheme(url: string): string {
  return url.replace(/^https?:\/\//iu, '');
}

/**
 * "Copia e cola" dinâmico (Manual de Padrões para Iniciação do Pix): campo 26 com a URL do payload
 * da cobrança (`loc.location`) e/ou campo 80 com a URL da recorrência do Pix Automático; nome e
 * cidade do recebedor; CRC-16/CCITT-FALSE no campo 63.
 */
export function buildPixBrCode(input: { locationUrl?: string; recLocationUrl?: string; merchantName: string; merchantCity: string }): string {
  if (!input.locationUrl && !input.recLocationUrl) throw new Error('PIX_BRCODE_LOCATION_REQUIRED');
  let payload = tlv('00', '01');
  if (input.locationUrl) {
    payload += tlv('01', '12');
    payload += tlv('26', tlv('00', 'br.gov.bcb.pix') + tlv('25', withoutScheme(input.locationUrl)));
  }
  payload += tlv('52', '0000') + tlv('53', '986') + tlv('58', 'BR');
  payload += tlv('59', emvText(input.merchantName, 25)) + tlv('60', emvText(input.merchantCity, 15));
  payload += tlv('62', tlv('05', '***'));
  if (input.recLocationUrl) payload += tlv('80', tlv('00', 'br.gov.bcb.pix') + tlv('25', withoutScheme(input.recLocationUrl)));
  payload += '6304';
  return payload + crc16Ccitt(payload);
}

// ---------------------------------------------------------------- erros

function timeoutError(): PaymentProviderError {
  return new PaymentProviderError('PAYMENT_PROVIDER_TIMEOUT', 504, 'O PSP do Pix demorou para responder. Nada foi confirmado; tente de novo em alguns minutos.');
}

function unavailableError(providerMessage?: string): PaymentProviderError {
  return new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'O PSP do Pix está indisponível agora. Tente de novo em alguns minutos.', providerMessage);
}

function authError(): PaymentProviderError {
  return new PaymentProviderError('PAYMENT_PROVIDER_AUTH', 502, 'O PSP do Pix recusou a credencial da empresa. Confira o client id, o segredo e o certificado em Integrações.');
}

function invalidResponseError(): PaymentProviderError {
  return new PaymentProviderError('PAYMENT_PROVIDER_INVALID_RESPONSE', 502, 'O PSP do Pix respondeu fora do padrão do Banco Central. Nada foi alterado; avise o suporte do DZ23.');
}

function webhookInvalid(): PaymentProviderError {
  return new PaymentProviderError('PAYMENT_WEBHOOK_SIGNATURE_INVALID', 400, 'Notificação do Pix inválida.');
}

function problemOf(body: unknown): PixApiProblem {
  return typeof body === 'object' && body !== null ? (body as PixApiProblem) : {};
}

function providerDetail(body: unknown): string | undefined {
  const problem = problemOf(body);
  const parts = [problem.detail, ...(problem.violacoes ?? []).map((item) => [item.propriedade, item.razao].filter(Boolean).join(': '))]
    .filter((item): item is string => typeof item === 'string' && item.length > 0);
  return parts.length > 0 ? parts.join(' | ').slice(0, 300) : undefined;
}

function isOperacaoInvalida(result: HttpResult): boolean {
  return (result.status === 400 || result.status === 409) && /OperacaoInvalida$/u.test(problemOf(result.body).type ?? '');
}

function mapFailure(result: HttpResult): PaymentProviderError {
  const detail = providerDetail(result.body);
  if (result.status === 401 || result.status === 403) return authError();
  if (result.status === 404) return rejected('Cobrança não encontrada no PSP do Pix.', detail, 404);
  if (result.status === 400 || result.status === 409 || result.status === 422) return rejected('O PSP do Pix recusou o pedido. Confira os dados da cobrança.', detail);
  if (result.status === 429 || result.status >= 500) return unavailableError(detail);
  return invalidResponseError();
}

// ---------------------------------------------------------------- leitura das respostas

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalidResponseError();
  return value as Record<string, unknown>;
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalidResponseError();
  return value;
}

function readPaid(list: unknown): { paidCents: number; paidAt: string; endToEndId: string } | null {
  if (list === undefined || list === null) return null;
  if (!Array.isArray(list)) throw invalidResponseError();
  let paidCents = 0;
  let first: { paidAt: string; endToEndId: string } | null = null;
  for (const item of list) {
    const record = asRecord(item);
    const cents = valorToCents(record.valor);
    const endToEndId = record.endToEndId;
    const horario = typeof record.horario === 'string' ? new Date(record.horario) : null;
    if (cents === null || typeof endToEndId !== 'string' || !END_TO_END_PATTERN.test(endToEndId) || !horario || Number.isNaN(horario.getTime())) {
      throw invalidResponseError();
    }
    paidCents += cents;
    first ??= { paidAt: horario.toISOString(), endToEndId };
  }
  return first ? { paidCents, ...first } : null;
}

function endOfDaySaoPaulo(date: string): string {
  // São Paulo não tem horário de verão desde 2019: fim do dia = 23:59:59.999 -03:00.
  return new Date(`${date}T23:59:59.999-03:00`).toISOString();
}

// ---------------------------------------------------------------- adaptador

export class PixBcbAdapter implements PaymentProvider, PixAutomaticoProvider {
  readonly id = 'pix_bcb' as const;
  readonly supports: readonly ChargeKind[] = ['pix', 'pix_automatico'];

  private readonly baseUrl: string;
  private readonly tokenUrl: string;
  private readonly network: PixBcbNetwork;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly certificatePfx: Buffer | undefined;
  private readonly certificatePassphrase: string | null;
  private readonly pixKey: string;
  private readonly merchantName: string;
  private readonly merchantCity: string;
  private readonly receiverAccount: PixReceiverAccount | undefined;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private token: { value: string; expiresAt: number } | null = null;
  private readonly dispatchers = new Map<string, Agent>();

  constructor(options: PixBcbAdapterOptions) {
    this.network = options.network;
    this.baseUrl = this.checkUrl(options.baseUrl);
    this.tokenUrl = options.tokenUrl ? this.checkUrl(options.tokenUrl) : `${this.baseUrl}/oauth/token`;
    // O segredo do cliente e o certificado só vão para a MESMA origem do PSP (protocolo, host e porta):
    // quem edita a conexão sem saber o segredo não consegue mandá-lo para um host seu.
    if (new URL(this.tokenUrl).origin !== new URL(this.baseUrl).origin) throw new Error('PIX_TOKEN_URL_ORIGIN_MISMATCH');
    if (options.network === 'psp' && (!options.certificatePfx || options.certificatePfx.length === 0)) {
      throw new Error('PIX_CERTIFICATE_REQUIRED');
    }
    if (!options.clientId?.trim() || !options.clientSecret?.trim()) throw new Error('PIX_CREDENTIAL_REQUIRED');
    const key = detectPixKey(options.pixKey);
    if (!key) throw new Error('PIX_KEY_INVALID');
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.certificatePfx = options.certificatePfx;
    this.certificatePassphrase = options.certificatePassphrase ?? null;
    this.pixKey = key.normalized;
    this.merchantName = options.merchantName;
    this.merchantCity = options.merchantCity;
    this.receiverAccount = options.receiverAccount;
    this.timeoutMs = options.timeoutMs ?? PIX_BCB_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
  }

  private checkUrl(value: string): string {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error('PIX_BASE_URL_INVALID');
    }
    if (url.username || url.password || url.search || url.hash) throw new Error('PIX_BASE_URL_INVALID');
    if (this.network === 'loopback') {
      const host = url.hostname.replace(/^\[|\]$/gu, '');
      if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') throw new Error('PIX_SIMULATOR_REQUIRES_LOOPBACK');
    } else {
      if (url.protocol !== 'https:') throw new Error('PIX_BASE_URL_MUST_USE_HTTPS');
      try {
        assertSafeIntegrationBaseUrl(url.toString());
      } catch {
        throw new Error('PIX_BASE_URL_UNSAFE');
      }
    }
    return url.toString().replace(/\/+$/u, '');
  }

  /** Fecha as conexões mTLS abertas (troca de credencial ou desligamento). */
  async close(): Promise<void> {
    const agents = [...this.dispatchers.values()];
    this.dispatchers.clear();
    await Promise.all(agents.map((agent) => agent.close().catch(() => undefined)));
  }

  // ------------------------------------------------------------ cobrança

  async createCharge(input: CreateChargeInput): Promise<ProviderCharge> {
    if (input.kind === 'pix_automatico') {
      throw rejected('A cobrança do Pix Automático é agendada pela recorrência autorizada (scheduleMandateCharge).');
    }
    if (input.kind !== 'pix') throw rejected('Este provedor só gera Pix. Boleto e link de cartão vão por outro provedor.');
    const txid = this.txidOf(input.chargeId);
    const amount = centsToValor(input.amountCents);
    const description = input.description.trim().slice(0, 140);

    if (input.dueDate === null) {
      const expiracao = input.expiresInSeconds ?? PIX_COB_DEFAULT_EXPIRATION_SECONDS;
      if (!Number.isSafeInteger(expiracao) || expiracao <= 0) throw rejected('Prazo de expiração do Pix inválido.');
      const body: PixCobRequest = { calendario: { expiracao }, valor: { original: amount }, chave: this.pixKey };
      const devedor = this.basicDevedor(input.payer);
      if (devedor) body.devedor = devedor;
      if (description) body.solicitacaoPagador = description;
      return this.putCharge('cob', txid, body, amount);
    }

    if (!isIsoDate(input.dueDate)) throw rejected('Vencimento inválido: use AAAA-MM-DD.');
    const devedor = this.basicDevedor(input.payer);
    if (!devedor) throw rejected('Pix com vencimento exige CPF ou CNPJ e nome do pagador.');
    const address = input.payer.address;
    if (input.payer.email) devedor.email = input.payer.email;
    if (address) {
      devedor.logradouro = `${address.street}, ${address.number}`.slice(0, 200);
      devedor.cidade = address.city.slice(0, 200);
      devedor.uf = address.uf;
      devedor.cep = address.cep.replace(/\D/gu, '');
    }
    const body: PixCobvRequest = {
      calendario: { dataDeVencimento: input.dueDate, validadeAposVencimento: PIX_COBV_VALIDITY_DAYS },
      devedor,
      valor: chargeTermsToCobvValor(input.amountCents, input.terms),
      chave: this.pixKey,
    };
    if (description) body.solicitacaoPagador = description;
    return this.putCharge('cobv', txid, body, amount);
  }

  async getCharge(providerChargeId: string): Promise<ProviderCharge> {
    const txid = this.checkTxid(providerChargeId);
    for (const kind of ['cob', 'cobv', 'cobr'] as const) {
      const result = await this.api('GET', `/v2/${kind}/${txid}`);
      if (result.status === 404) continue;
      if (result.status !== 200) throw mapFailure(result);
      return kind === 'cobr' ? this.mapCobR(result.body, txid) : this.mapCob(result.body, txid);
    }
    throw rejected('Cobrança não encontrada no PSP do Pix.', undefined, 404);
  }

  async findCharge(chargeId: string): Promise<ProviderCharge | null> {
    return this.getCharge(this.txidOf(chargeId)).catch((error: unknown) => {
      if (error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_REJECTED' && error.statusCode === 404) return null;
      throw error;
    });
  }

  async cancelCharge(providerChargeId: string): Promise<void> {
    const txid = this.checkTxid(providerChargeId);
    const attempts = [
      { path: `/v2/cob/${txid}`, body: { status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' } },
      { path: `/v2/cobv/${txid}`, body: { status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' } },
      { path: `/v2/cobr/${txid}`, body: { status: 'CANCELADA' } },
    ];
    for (const attempt of attempts) {
      const result = await this.api('PATCH', attempt.path, attempt.body);
      if (result.status === 404) continue;
      if (result.status !== 200) throw mapFailure(result);
      return;
    }
    throw rejected('Cobrança não encontrada no PSP do Pix.', undefined, 404);
  }

  /** Registra a URL de notificação (Pix recebido, recorrência e cobrança recorrente). */
  async configureWebhooks(webhookUrl: string): Promise<void> {
    let url: URL;
    try {
      url = new URL(webhookUrl);
    } catch {
      throw rejected('URL do webhook inválida.');
    }
    if (this.network === 'psp' && url.protocol !== 'https:') throw rejected('O webhook do Pix precisa de https.');
    const body = { webhookUrl: url.toString() };
    for (const path of [`/v2/webhook/${encodeURIComponent(this.pixKey)}`, '/v2/webhookrec', '/v2/webhookcobr']) {
      const result = await this.api('PUT', path, body);
      if (result.status < 200 || result.status > 299) throw mapFailure(result);
    }
  }

  /**
   * O padrão não assina o corpo: aqui só se valida o formato (até 256 KB). Quem chama exige o token
   * secreto no caminho e confirma com `getCharge` antes de dar baixa.
   */
  verifyWebhook(rawBody: Buffer, _headers: Readonly<Record<string, string | undefined>>): PaymentWebhookEvent[] {
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || rawBody.length > PIX_WEBHOOK_MAX_BYTES) throw webhookInvalid();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw webhookInvalid();
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw webhookInvalid();
    const record = parsed as Record<string, unknown>;
    const keys = ['pix', 'recs', 'cobsr'].filter((key) => key in record);
    if (keys.length !== 1 || !Array.isArray(record[keys[0]!])) throw webhookInvalid();
    const items = record[keys[0]!] as unknown[];
    try {
      if (keys[0] === 'pix') return items.flatMap((item) => this.pixEvent(item));
      if (keys[0] === 'recs') return items.flatMap((item) => this.recEvent(item));
      return items.flatMap((item) => this.cobrEvents(item));
    } catch {
      throw webhookInvalid();
    }
  }

  async healthCheck(): Promise<ProviderHealth> {
    const started = Date.now();
    try {
      this.token = null;
      await this.accessToken();
      const latencyMs = Date.now() - started;
      return {
        status: latencyMs > HEALTH_DEGRADED_MS ? 'degradado' : 'ok',
        checkedAt: new Date().toISOString(),
        latencyMs,
        message: latencyMs > HEALTH_DEGRADED_MS ? 'O PSP do Pix respondeu, mas devagar.' : 'O PSP do Pix respondeu e aceitou a credencial.',
      };
    } catch (error) {
      const code = error instanceof PaymentProviderError ? error.code : 'PAYMENT_PROVIDER_UNAVAILABLE';
      return {
        status: 'falha',
        checkedAt: new Date().toISOString(),
        latencyMs: Date.now() - started,
        message: code === 'PAYMENT_PROVIDER_AUTH'
          ? 'O PSP do Pix recusou a credencial. Confira client id, segredo e certificado.'
          : code === 'PAYMENT_PROVIDER_TIMEOUT' ? 'O PSP do Pix não respondeu no prazo.' : 'O PSP do Pix está indisponível.',
      };
    }
  }

  // ------------------------------------------------------------ Pix Automático

  async createMandate(input: Parameters<PixAutomaticoProvider['createMandate']>[0]): Promise<{ providerMandateId: string; authorizationPayload: string }> {
    const devedor = this.basicDevedor(input.payer);
    if (!devedor) throw rejected('O Pix Automático exige CPF ou CNPJ e nome do pagador.');
    if (!input.contractRef.trim() || input.contractRef.length > 35) throw rejected('Identificador do contrato do Pix Automático: de 1 a 35 caracteres.');
    if (!isIsoDate(input.startDate) || (input.endDate !== null && (!isIsoDate(input.endDate) || input.endDate < input.startDate))) {
      throw rejected('Datas da recorrência inválidas: AAAA-MM-DD, com o fim depois do início.');
    }
    // API Pix 2.10.0 (RecSolicitada): só `valor.valorRec` (fixo) ou `valor.valorMinimoRecebedor` (PISO). Não há
    // teto definido pelo recebedor (o limite máximo é do pagador, no app do banco): o valor máximo é recusado,
    // nunca mandado como valor mínimo.
    if (input.maxAmountCents !== null) {
      throw rejected('O Pix Automático do Banco Central não aceita valor máximo definido pela empresa: o limite é escolhido pelo pagador no app do banco. Use valor fixo ou deixe sem valor.');
    }
    const frequency = PERIODICIDADE[input.frequency];
    if (!frequency) throw rejected('Periodicidade do Pix Automático inválida.');

    const loc = await this.api('POST', '/v2/locrec');
    if (loc.status !== 201 && loc.status !== 200) throw mapFailure(loc);
    const locRecord = asRecord(loc.body);
    if (typeof locRecord.id !== 'number' || !Number.isSafeInteger(locRecord.id)) throw invalidResponseError();

    const body: PixRecRequest = {
      vinculo: { contrato: input.contractRef.trim(), devedor: { ...('cpf' in devedor ? { cpf: devedor.cpf } : { cnpj: devedor.cnpj }), nome: devedor.nome.slice(0, 140) } },
      calendario: { dataInicial: input.startDate, periodicidade: frequency },
      politicaRetentativa: 'NAO_PERMITE',
      loc: locRecord.id,
    };
    if (input.endDate !== null) body.calendario.dataFinal = input.endDate;
    if (input.fixedAmountCents !== null) body.valor = { valorRec: centsToValor(input.fixedAmountCents) };

    const result = await this.api('POST', '/v2/rec', body);
    if (result.status !== 201 && result.status !== 200) throw mapFailure(result);
    const rec = asRecord(result.body);
    if (typeof rec.idRec !== 'string' || !REC_ID_PATTERN.test(rec.idRec)) throw invalidResponseError();
    const recLoc = rec.loc === undefined ? {} : asRecord(rec.loc);
    const location = optionalString(recLoc, 'location') ?? optionalString(locRecord, 'location');
    if (!location) throw invalidResponseError();
    return {
      providerMandateId: rec.idRec,
      authorizationPayload: buildPixBrCode({ recLocationUrl: location, merchantName: this.merchantName, merchantCity: this.merchantCity }),
    };
  }

  /**
   * Jornada 1: pede ao PSP do pagador que mostre a autorização no app dele (`POST /v2/solicrec`).
   * Precisa da conta do pagador; sem ela, a autorização segue pelo BR Code (Jornada 2).
   */
  async requestMandateConfirmation(input: {
    providerMandateId: string;
    destinatario: { conta: string; ispbParticipante: string; agencia?: string; document: { kind: 'cpf' | 'cnpj'; value: string } };
    expiresAt: string;
  }): Promise<{ idSolicRec: string; status: PixSolicRecStatus }> {
    const idRec = this.checkIdRec(input.providerMandateId);
    const { destinatario } = input;
    const document = destinatario.document.value.replace(/[\s./-]/gu, '').toUpperCase();
    const expires = new Date(input.expiresAt);
    if (!ISPB_PATTERN.test(destinatario.ispbParticipante) || !destinatario.conta.trim() || destinatario.conta.length > 20
      || (destinatario.agencia !== undefined && destinatario.agencia.length > 4) || Number.isNaN(expires.getTime())
      || !(destinatario.document.kind === 'cpf' ? CPF_PATTERN : CNPJ_PATTERN).test(document)) {
      throw rejected('Dados da conta do pagador inválidos para pedir a autorização do Pix Automático.');
    }
    const body: PixSolicRecRequest = {
      idRec,
      calendario: { dataExpiracaoSolicitacao: expires.toISOString() },
      destinatario: {
        conta: destinatario.conta,
        ispbParticipante: destinatario.ispbParticipante,
        ...(destinatario.agencia !== undefined ? { agencia: destinatario.agencia } : {}),
        ...(destinatario.document.kind === 'cpf' ? { cpf: document } : { cnpj: document }),
      },
    };
    const result = await this.api('POST', '/v2/solicrec', body);
    if (result.status !== 201 && result.status !== 200) throw mapFailure(result);
    const record = asRecord(result.body);
    const status = record.status;
    if (typeof record.idSolicRec !== 'string' || !REC_ID_PATTERN.test(record.idSolicRec)
      || typeof status !== 'string' || !['CRIADA', 'ENVIADA', 'RECEBIDA', 'REJEITADA', 'ACEITA', 'EXPIRADA', 'CANCELADA'].includes(status)) {
      throw invalidResponseError();
    }
    return { idSolicRec: record.idSolicRec, status: status as PixSolicRecStatus };
  }

  async cancelMandate(providerMandateId: string): Promise<void> {
    const idRec = this.checkIdRec(providerMandateId);
    const result = await this.api('PATCH', `/v2/rec/${idRec}`, { status: 'CANCELADA' });
    if (result.status !== 200) throw mapFailure(result);
  }

  async scheduleMandateCharge(input: { chargeId: string; providerMandateId: string; dueDate: string; amountCents: number; timeZone?: string }): Promise<ProviderCharge> {
    assertPixAutomaticoWindow(input.dueDate, this.now(), input.timeZone);
    const idRec = this.checkIdRec(input.providerMandateId);
    const txid = this.txidOf(input.chargeId);
    const amount = centsToValor(input.amountCents);
    if (!this.receiverAccount) {
      throw new PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503, 'Falta a conta recebedora da empresa na conexão do Pix para agendar o Pix Automático. Complete em Integrações.');
    }
    const body: PixCobRRequest = {
      idRec,
      calendario: { dataDeVencimento: input.dueDate },
      valor: { original: amount },
      ajusteDiaUtil: true,
      recebedor: this.receiverAccount,
    };
    const result = await this.api('PUT', `/v2/cobr/${txid}`, body);
    if (result.status === 201 || result.status === 200) return this.mapCobR(result.body, txid);
    if (isOperacaoInvalida(result)) {
      const existing = await this.api('GET', `/v2/cobr/${txid}`);
      if (existing.status === 200) {
        const charge = this.mapCobR(existing.body, txid);
        if (asRecord(asRecord(existing.body).valor).original === amount && asRecord(existing.body).idRec === idRec) return charge;
        throw rejected('Esta cobrança já foi agendada no PSP com outro valor ou outra recorrência.', providerDetail(result.body));
      }
    }
    throw mapFailure(result);
  }

  // ------------------------------------------------------------ internos

  private txidOf(chargeId: string): string {
    try {
      return buildTxid(chargeId);
    } catch {
      throw rejected('Identificador da cobrança inválido (precisa ser um uuid).');
    }
  }

  private checkTxid(value: string): string {
    if (typeof value !== 'string' || !isValidTxid(value)) throw rejected('txid inválido: use de 26 a 35 letras e números.');
    return value;
  }

  private checkIdRec(value: string): string {
    if (typeof value !== 'string' || !REC_ID_PATTERN.test(value)) throw rejected('Identificador da recorrência do Pix Automático inválido.');
    return value;
  }

  private basicDevedor(payer: ChargePayer): (PixDevedor & { email?: string; logradouro?: string; cidade?: string; uf?: string; cep?: string }) | null {
    if (!payer.document) return null;
    const nome = payer.name.trim().slice(0, 200);
    const value = payer.document.value.replace(/[\s./-]/gu, '').toUpperCase();
    if (!nome) throw rejected('Nome do pagador obrigatório no Pix.');
    if (payer.document.kind === 'cpf') {
      if (!CPF_PATTERN.test(value)) throw rejected('CPF do pagador inválido.');
      return { cpf: value, nome };
    }
    if (!CNPJ_PATTERN.test(value)) throw rejected('CNPJ do pagador inválido.');
    return { cnpj: value, nome };
  }

  private async putCharge(kind: 'cob' | 'cobv', txid: string, body: PixCobRequest | PixCobvRequest, amount: string): Promise<ProviderCharge> {
    const result = await this.api('PUT', `/v2/${kind}/${txid}`, body);
    if (result.status === 201 || result.status === 200) return this.mapCob(result.body, txid);
    if (isOperacaoInvalida(result)) {
      // txid já usado: repetição do mesmo pedido (idempotente) ou conflito de valor.
      const existing = await this.api('GET', `/v2/${kind}/${txid}`);
      if (existing.status === 200) {
        const charge = this.mapCob(existing.body, txid);
        if (asRecord(asRecord(existing.body).valor).original === amount) return charge;
        throw rejected('Esta cobrança já existe no PSP com outro valor. Gere uma cobrança nova.', providerDetail(result.body));
      }
    }
    throw mapFailure(result);
  }

  private mapCob(raw: unknown, txid: string): ProviderCharge {
    const record = asRecord(raw);
    if (record.txid !== txid) throw invalidResponseError();
    const status = record.status;
    const calendario = asRecord(record.calendario);
    const valor = asRecord(record.valor);
    const amountCents = valorToCents(valor.original);
    if (amountCents === null) throw invalidResponseError();
    const charge: ProviderCharge = { providerChargeId: txid, txid, status: 'ativa', amountCents };
    const copiaECola = optionalString(record, 'pixCopiaECola');
    if (copiaECola) charge.pixCopiaECola = copiaECola;

    if (typeof calendario.dataDeVencimento === 'string') {
      if (!isIsoDate(calendario.dataDeVencimento)) throw invalidResponseError();
      const validity = typeof calendario.validadeAposVencimento === 'number' ? calendario.validadeAposVencimento : PIX_COBV_VALIDITY_DAYS;
      charge.expiresAt = endOfDaySaoPaulo(addDays(calendario.dataDeVencimento, validity));
    } else {
      const criacao = typeof calendario.criacao === 'string' ? new Date(calendario.criacao) : null;
      const expiracao = calendario.expiracao;
      if (!criacao || Number.isNaN(criacao.getTime()) || typeof expiracao !== 'number' || !Number.isSafeInteger(expiracao)) throw invalidResponseError();
      charge.expiresAt = new Date(criacao.getTime() + expiracao * 1000).toISOString();
    }

    if (status === 'CONCLUIDA') {
      // Sem o array `pix` não há valor pago: continua "ativa" (sem baixa) até a reconsulta trazer o pagamento.
      const paid = readPaid(record.pix);
      if (paid) Object.assign(charge, paid, { status: 'paga' });
    } else if (status === 'REMOVIDA_PELO_USUARIO_RECEBEDOR' || status === 'REMOVIDA_PELO_PSP') {
      charge.status = 'cancelada';
    } else if (status === 'ATIVA') {
      charge.status = this.now().getTime() > Date.parse(charge.expiresAt) ? 'expirada' : 'ativa';
    } else {
      throw invalidResponseError();
    }
    return charge;
  }

  private mapCobR(raw: unknown, txid: string): ProviderCharge {
    const record = asRecord(raw);
    if (record.txid !== txid || typeof record.idRec !== 'string') throw invalidResponseError();
    const calendario = asRecord(record.calendario);
    if (typeof calendario.dataDeVencimento !== 'string' || !isIsoDate(calendario.dataDeVencimento)) throw invalidResponseError();
    const amountCents = valorToCents(asRecord(record.valor).original);
    if (amountCents === null) throw invalidResponseError();
    const charge: ProviderCharge = { providerChargeId: txid, txid, status: 'ativa', amountCents, expiresAt: endOfDaySaoPaulo(calendario.dataDeVencimento) };
    switch (record.status) {
      case 'CRIADA':
      case 'ATIVA':
        break;
      case 'CONCLUIDA': {
        // Sem o array `pix` não há valor pago: continua "ativa" (sem baixa) até a reconsulta trazer o pagamento.
        const paid = readPaid(record.pix);
        if (paid) Object.assign(charge, paid, { status: 'paga' });
        break;
      }
      case 'EXPIRADA':
        charge.status = 'expirada';
        break;
      case 'REJEITADA':
      case 'CANCELADA':
        charge.status = 'cancelada';
        break;
      default:
        throw invalidResponseError();
    }
    return charge;
  }

  private pixEvent(item: unknown): PaymentWebhookEvent[] {
    const record = asRecord(item);
    const cents = valorToCents(record.valor);
    const endToEndId = record.endToEndId;
    const horario = typeof record.horario === 'string' ? new Date(record.horario) : null;
    if (cents === null || typeof endToEndId !== 'string' || !END_TO_END_PATTERN.test(endToEndId) || !horario || Number.isNaN(horario.getTime())) {
      throw invalidResponseError();
    }
    if (record.txid === undefined || record.txid === null) return []; // Pix sem cobrança (QR estático): não é baixa.
    if (typeof record.txid !== 'string' || !isValidTxid(record.txid)) throw invalidResponseError();
    return [{ eventId: endToEndId, type: 'charge.paid', providerChargeId: record.txid, paidCents: cents, paidAt: horario.toISOString(), endToEndId }];
  }

  private recEvent(item: unknown): PaymentWebhookEvent[] {
    const record = asRecord(item);
    const idRec = record.idRec;
    const status = record.status;
    if (typeof idRec !== 'string' || !REC_ID_PATTERN.test(idRec) || typeof status !== 'string') throw invalidResponseError();
    const type = status === 'APROVADA' ? 'mandate.authorized'
      : status === 'REJEITADA' || status === 'EXPIRADA' ? 'mandate.rejected'
        : status === 'CANCELADA' ? 'mandate.cancelled'
          : status === 'CRIADA' ? null : undefined;
    if (type === undefined) throw invalidResponseError();
    if (type === null) return [];
    return [{ eventId: `rec:${idRec}:${status}`, type, providerMandateId: idRec, occurredAt: this.statusInstant(record.atualizacao, status) }];
  }

  private cobrEvents(item: unknown): PaymentWebhookEvent[] {
    const record = asRecord(item);
    const txid = record.txid;
    const status = record.status;
    if (typeof txid !== 'string' || !isValidTxid(txid) || typeof status !== 'string') throw invalidResponseError();
    switch (status) {
      case 'CONCLUIDA': {
        if (record.pix === undefined) return [];
        if (!Array.isArray(record.pix)) throw invalidResponseError();
        return record.pix.flatMap((pix) => this.pixEvent({ ...asRecord(pix), txid }));
      }
      case 'CANCELADA':
      case 'REJEITADA':
        return [{ eventId: `cobr:${txid}:${status}`, type: 'charge.cancelled', providerChargeId: txid, occurredAt: this.statusInstant(record.atualizacao, status) }];
      case 'EXPIRADA':
        return [{ eventId: `cobr:${txid}:${status}`, type: 'charge.expired', providerChargeId: txid, occurredAt: this.statusInstant(record.atualizacao, status) }];
      case 'CRIADA':
      case 'ATIVA':
        return [];
      default:
        throw invalidResponseError();
    }
  }

  private statusInstant(history: unknown, status: string): string {
    if (Array.isArray(history)) {
      for (const entry of [...history].reverse()) {
        const record = asRecord(entry);
        if (record.status === status && typeof record.data === 'string') {
          const date = new Date(record.data);
          if (!Number.isNaN(date.getTime())) return date.toISOString();
        }
      }
    }
    throw invalidResponseError();
  }

  // ------------------------------------------------------------ HTTP

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now()) return this.token.value;
    const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`, 'utf8').toString('base64');
    const form = new URLSearchParams({ grant_type: 'client_credentials', scope: OAUTH_SCOPES }).toString();
    const result = await this.request('POST', new URL(this.tokenUrl), {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
    }, form);
    if (result.status === 400 || result.status === 401 || result.status === 403) throw authError();
    if (result.status !== 200) throw mapFailure(result);
    const record = asRecord(result.body);
    const value = record.access_token;
    const expiresIn = typeof record.expires_in === 'number' && record.expires_in > 0 ? record.expires_in : 300;
    if (typeof value !== 'string' || value.length === 0) throw invalidResponseError();
    this.token = { value, expiresAt: Date.now() + Math.max(expiresIn * 1000 - TOKEN_SAFETY_MS, 1_000) };
    return value;
  }

  private async api(method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: ApiPath, body?: unknown): Promise<HttpResult> {
    const url = new URL(`${this.baseUrl}${path}`);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headers: Record<string, string> = { authorization: `Bearer ${await this.accessToken()}` };
      if (payload !== undefined) headers['content-type'] = 'application/json';
      const result = await this.request(method, url, headers, payload);
      if (result.status !== 401 || attempt === 1) return result;
      this.token = null; // token vencido ou revogado: pede outro uma vez.
    }
    throw authError();
  }

  private async request(method: string, url: URL, headers: Record<string, string>, body?: string): Promise<HttpResult> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const init: RequestInit = {
      method,
      headers: { accept: 'application/json', 'user-agent': 'DZ23/1.0', ...headers },
      redirect: 'error',
      signal: controller.signal,
      ...(body !== undefined ? { body } : {}),
    };
    try {
      let response: Response;
      try {
        response = this.network === 'psp'
          ? (await undiciFetch(url, { ...init, dispatcher: await this.dispatcherFor(url) } as unknown as UndiciRequestInit)) as unknown as Response
          : await globalThis.fetch(url, init);
      } catch {
        if (timedOut) throw timeoutError();
        throw unavailableError();
      }
      let text: string;
      try {
        text = await readLimited(response);
      } catch {
        if (timedOut) throw timeoutError();
        throw unavailableError();
      }
      if (text.length === 0) return { status: response.status, body: undefined };
      try {
        return { status: response.status, body: JSON.parse(text) as unknown };
      } catch {
        if (response.status >= 400) return { status: response.status, body: undefined };
        throw invalidResponseError();
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** mTLS com o certificado da empresa e IP público fixado na resolução (sem DNS rebinding). */
  private async dispatcherFor(url: URL): Promise<Agent> {
    const cached = this.dispatchers.get(url.origin);
    if (cached) return cached;
    const selected = selectPreferredPublicAddress(await resolvePublicAddresses(url.hostname));
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all) {
        callback(null, [{ address: selected.address, family: selected.family }]);
        return;
      }
      callback(null, selected.address, selected.family);
    };
    const agent = new Agent({
      connect: {
        pfx: this.certificatePfx,
        ...(this.certificatePassphrase !== null ? { passphrase: this.certificatePassphrase } : {}),
        servername: url.hostname,
        lookup,
      },
    });
    this.dispatchers.set(url.origin, agent);
    return agent;
  }
}

async function readLimited(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('PIX_RESPONSE_TOO_LARGE');
  }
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
      throw new Error('PIX_RESPONSE_TOO_LARGE');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
