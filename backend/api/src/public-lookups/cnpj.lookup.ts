/**
 * Consulta de CNPJ pelo backend (F1-A3).
 *
 * O navegador não fala mais com a BrasilAPI: chama `GET /api/lookups/cnpj/:cnpj`, e esta função
 * consulta o provedor público por `fetchPinnedPublicUrl` (só endereços públicos), corta a resposta
 * em 256 KB, devolve só os campos que o DZ23 usa, com o CNAE em código e a sugestão de ramo da
 * tabela compartilhada (`backend/shared`). Quando a base pública não ajuda (CNPJ desconhecido,
 * alfanumérico novo, provedor lento ou fora do ar), o erro sempre diz a próxima ação: preencher
 * os dados na mão. Nada aqui trava o cadastro.
 */
import { suggestBranchFromCnae, type BranchSuggestion } from '../../../shared/src/business-branch.js';
import { normalizeCnpj } from '../../../shared/src/cnpj.js';
import { fetchPinnedPublicUrl } from '../security/public-network-fetch.js';
import { PublicLookupError } from './open-food-facts.lookup.js';

export const CNPJ_LOOKUP_DEFAULT_BASE_URL = 'https://brasilapi.com.br/api/cnpj/v1';
export const CNPJ_LOOKUP_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_TEXT_LENGTH = 240;
const MAX_SECONDARY_CNAES = 100;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 1_000;
const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MANUAL_FILL_HINT = 'Preencha os dados da empresa manualmente.';

export type CnpjTaxRegimeHint = 'mei' | 'simples' | 'nao_optante' | null;

export interface CnpjCnae {
  code: string;
  description: string;
}

export interface CnpjAddress {
  street?: string;
  number?: string;
  complement?: string;
  district?: string;
  city?: string;
  cityIbge?: string;
  state?: string;
  postalCode?: string;
}

export interface CnpjLookupResult {
  cnpj: string;
  legalName: string;
  tradeName?: string;
  status?: string;
  openedAt?: string;
  cnaePrimary: CnpjCnae;
  cnaeSecondary: CnpjCnae[];
  legalNature?: string;
  taxRegimeHint: CnpjTaxRegimeHint;
  address: CnpjAddress;
  email?: string;
  phone?: string;
  branchSuggestion: BranchSuggestion | null;
}

export type CnpjLookupErrorCode =
  | 'CNPJ_INVALID'
  | 'CNPJ_NOT_FOUND'
  | 'CNPJ_PROVIDER_TIMEOUT'
  | 'CNPJ_PROVIDER_UNAVAILABLE'
  | 'CNPJ_RATE_LIMITED';

/**
 * Erro da consulta. `expose` deixa a mensagem chegar ao cliente também nos 5xx (o tratador global
 * esconde mensagens de 5xx que não foram feitas para o usuário); `responseHeaders` só leva o
 * `retry-after`, que é o único cabeçalho de erro permitido.
 */
export class CnpjLookupError extends PublicLookupError {
  readonly expose = true;
  readonly responseHeaders?: Record<string, string>;

  constructor(code: CnpjLookupErrorCode, message: string, statusCode: number, retryAfterSeconds?: number) {
    super(code, message, statusCode);
    this.name = 'CnpjLookupError';
    if (retryAfterSeconds !== undefined) this.responseHeaders = { 'retry-after': String(retryAfterSeconds) };
  }
}

export function invalidCnpjError(): CnpjLookupError {
  return new CnpjLookupError('CNPJ_INVALID', 'CNPJ inválido. Confira os 14 caracteres e tente de novo.', 400);
}

function notFoundError(): CnpjLookupError {
  return new CnpjLookupError('CNPJ_NOT_FOUND', 'Não encontramos este CNPJ na base pública. Preencha os dados.', 404);
}

function timeoutError(): CnpjLookupError {
  return new CnpjLookupError('CNPJ_PROVIDER_TIMEOUT', `A base pública de CNPJ demorou para responder. Tente de novo ou ${lowerFirst(MANUAL_FILL_HINT)}`, 504);
}

function unavailableError(): CnpjLookupError {
  return new CnpjLookupError('CNPJ_PROVIDER_UNAVAILABLE', `A base pública de CNPJ está indisponível agora. ${MANUAL_FILL_HINT}`, 502);
}

export function rateLimitedError(retryAfterSeconds: number, message?: string): CnpjLookupError {
  return new CnpjLookupError(
    'CNPJ_RATE_LIMITED',
    message ?? `Muitas consultas de CNPJ em pouco tempo. Aguarde um minuto ou ${lowerFirst(MANUAL_FILL_HINT)}`,
    429,
    retryAfterSeconds,
  );
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** Cache LRU em memória, só de respostas 200 (24 h, até 1.000 CNPJs). */
export class CnpjLookupCache {
  readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, { value: CnpjLookupResult; expiresAt: number }>();

  constructor(options: { maxEntries?: number; ttlMs?: number; now?: () => number } = {}) {
    this.maxEntries = options.maxEntries ?? CACHE_MAX_ENTRIES;
    this.ttlMs = options.ttlMs ?? CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  get(cnpj: string): CnpjLookupResult | undefined {
    const entry = this.entries.get(cnpj);
    if (!entry) return undefined;
    this.entries.delete(cnpj);
    if (entry.expiresAt <= this.now()) return undefined;
    this.entries.set(cnpj, entry);
    return entry.value;
  }

  set(cnpj: string, value: CnpjLookupResult): void {
    this.entries.delete(cnpj);
    this.entries.set(cnpj, { value, expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/** Janela fixa de 1 minuto, 10 consultas por usuário (não por sessão). */
export class CnpjUserRateLimiter {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly windows = new Map<string, { startedAt: number; count: number }>();

  constructor(options: { max?: number; windowMs?: number; now?: () => number } = {}) {
    this.max = options.max ?? RATE_LIMIT_MAX;
    this.windowMs = options.windowMs ?? RATE_LIMIT_WINDOW_MS;
    this.now = options.now ?? Date.now;
  }

  consume(userId: string): boolean {
    const now = this.now();
    this.prune(now);
    const current = this.windows.get(userId);
    if (!current || now - current.startedAt >= this.windowMs) {
      this.windows.set(userId, { startedAt: now, count: 1 });
      return true;
    }
    if (current.count >= this.max) return false;
    current.count += 1;
    return true;
  }

  retryAfterSeconds(userId: string): number {
    const current = this.windows.get(userId);
    if (!current) return 0;
    return Math.max(1, Math.ceil((current.startedAt + this.windowMs - this.now()) / 1000));
  }

  // Mantém o mapa limitado: janelas vencidas saem quando ele cresce.
  private prune(now: number): void {
    if (this.windows.size < 10_000) return;
    for (const [key, value] of this.windows) {
      if (now - value.startedAt >= this.windowMs) this.windows.delete(key);
    }
  }
}

export interface CnpjLookupOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  cache?: CnpjLookupCache;
}

interface BrasilApiCnpjPayload {
  cnpj?: unknown;
  razao_social?: unknown;
  nome_fantasia?: unknown;
  descricao_situacao_cadastral?: unknown;
  data_inicio_atividade?: unknown;
  cnae_fiscal?: unknown;
  cnae_fiscal_descricao?: unknown;
  cnaes_secundarios?: unknown;
  natureza_juridica?: unknown;
  opcao_pelo_simples?: unknown;
  opcao_pelo_mei?: unknown;
  logradouro?: unknown;
  numero?: unknown;
  complemento?: unknown;
  bairro?: unknown;
  municipio?: unknown;
  codigo_municipio_ibge?: unknown;
  uf?: unknown;
  cep?: unknown;
  email?: unknown;
  ddd_telefone_1?: unknown;
}

export async function lookupCnpj(input: string, options: CnpjLookupOptions = {}): Promise<CnpjLookupResult> {
  const cnpj = normalizeCnpj(input);
  if (!cnpj) throw invalidCnpjError();

  const cached = options.cache?.get(cnpj);
  if (cached) return cached;

  const baseUrl = (options.baseUrl ?? CNPJ_LOOKUP_DEFAULT_BASE_URL).replace(/\/+$/u, '');
  const url = new URL(`${baseUrl}/${encodeURIComponent(cnpj)}`);
  const raw = await fetchProvider(url, options);

  let payload: BrasilApiCnpjPayload;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    payload = parsed as BrasilApiCnpjPayload;
  } catch {
    throw unavailableError();
  }

  const result = mapPayload(cnpj, payload);
  options.cache?.set(cnpj, result);
  return result;
}

class ResponseTooLargeError extends Error {}

async function readBodyWithLimit(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchProvider(url: URL, options: CnpjLookupOptions): Promise<string> {
  // `setTimeout` + AbortController (e não AbortSignal.timeout) para o prazo ser testável com relógio falso.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? CNPJ_LOOKUP_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;

  try {
    let response: Response;
    try {
      response = await fetchPinnedPublicUrl(url, {
        headers: { accept: 'application/json', 'user-agent': 'DZ23/1.0 (https://dz23.com.br; suporte@dz23.com.br)' },
        redirect: 'error',
        signal,
      }, options.fetch);
    } catch {
      if (timedOut) throw timeoutError();
      throw unavailableError();
    }

    // O CNPJ já passou na nossa validação; se a base pública o recusa (400) ou não o conhece (404),
    // para o dono é a mesma coisa: preencher na mão. Cobre o CNPJ alfanumérico que a base ainda não tem.
    if (response.status === 404 || response.status === 400) {
      await response.body?.cancel().catch(() => undefined);
      throw notFoundError();
    }
    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      throw rateLimitedError(60, `A base pública de CNPJ limitou as consultas agora. Tente de novo em alguns minutos ou ${lowerFirst(MANUAL_FILL_HINT)}`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw unavailableError();
    }

    const declaredLength = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw unavailableError();
    }
    // F1-FIX1: sem content-length (ou mentindo), o corpo é lido em stream e a leitura para assim
    // que passar de 256 KB; o resto nunca é baixado.
    let raw: string;
    try {
      raw = await readBodyWithLimit(response, MAX_RESPONSE_BYTES);
    } catch (error) {
      if (error instanceof ResponseTooLargeError) throw unavailableError();
      if (timedOut) throw timeoutError();
      throw unavailableError();
    }
    return raw;
  } finally {
    clearTimeout(timer);
  }
}

function mapPayload(cnpj: string, payload: BrasilApiCnpjPayload): CnpjLookupResult {
  const providerCnpj = typeof payload.cnpj === 'string' ? normalizeCnpj(payload.cnpj) : null;
  if (typeof payload.cnpj === 'string' && providerCnpj !== cnpj) throw unavailableError();

  const legalName = safeText(payload.razao_social);
  const primaryCode = cnaeCode(payload.cnae_fiscal);
  if (!legalName || !primaryCode) throw unavailableError();

  const cnaePrimary: CnpjCnae = { code: primaryCode, description: safeText(payload.cnae_fiscal_descricao) ?? '' };
  const cnaeSecondary = secondaryCnaes(payload.cnaes_secundarios);
  const tradeName = safeText(payload.nome_fantasia);
  const status = safeText(payload.descricao_situacao_cadastral);
  const openedAt = isoDate(payload.data_inicio_atividade);
  const legalNature = safeText(payload.natureza_juridica);
  const email = safeEmail(payload.email);
  const phone = digitsOnly(payload.ddd_telefone_1, 8, 13);

  return {
    cnpj,
    legalName,
    ...(tradeName ? { tradeName } : {}),
    ...(status ? { status } : {}),
    ...(openedAt ? { openedAt } : {}),
    cnaePrimary,
    cnaeSecondary,
    ...(legalNature ? { legalNature } : {}),
    taxRegimeHint: taxRegimeHint(payload.opcao_pelo_mei, payload.opcao_pelo_simples),
    address: mapAddress(payload),
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    branchSuggestion: suggestBranchFromCnae(primaryCode, cnaeSecondary.map((item) => item.code)),
  };
}

function mapAddress(payload: BrasilApiCnpjPayload): CnpjAddress {
  const address: CnpjAddress = {};
  const street = safeText(payload.logradouro);
  const number = safeText(payload.numero, 20);
  const complement = safeText(payload.complemento);
  const district = safeText(payload.bairro);
  const city = safeText(payload.municipio);
  const cityIbge = digitsOnly(payload.codigo_municipio_ibge, 7, 7);
  const state = typeof payload.uf === 'string' && /^[A-Za-z]{2}$/u.test(payload.uf.trim()) ? payload.uf.trim().toUpperCase() : undefined;
  const postalCode = digitsOnly(payload.cep, 8, 8);
  if (street) address.street = street;
  if (number) address.number = number;
  if (complement) address.complement = complement;
  if (district) address.district = district;
  if (city) address.city = city;
  if (cityIbge) address.cityIbge = cityIbge;
  if (state) address.state = state;
  if (postalCode) address.postalCode = postalCode;
  return address;
}

function taxRegimeHint(mei: unknown, simples: unknown): CnpjTaxRegimeHint {
  if (mei === true) return 'mei';
  if (simples === true) return 'simples';
  if (simples === false) return 'nao_optante';
  return null;
}

/** CNAE vem numérico da BrasilAPI (4712100); divisões 01–09 perdem o zero à esquerda (111301). */
function cnaeCode(value: unknown): string | null {
  let digits: string;
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) digits = String(value);
  else if (typeof value === 'string') digits = value.replace(/\D/gu, '');
  else return null;
  if (digits.length === 0 || digits.length > 7 || /^0+$/u.test(digits)) return null;
  return digits.padStart(7, '0');
}

function secondaryCnaes(value: unknown): CnpjCnae[] {
  if (!Array.isArray(value)) return [];
  const result: CnpjCnae[] = [];
  for (const item of value.slice(0, MAX_SECONDARY_CNAES)) {
    if (typeof item !== 'object' || item === null) continue;
    const code = cnaeCode((item as { codigo?: unknown }).codigo);
    if (!code || result.some((existing) => existing.code === code)) continue;
    result.push({ code, description: safeText((item as { descricao?: unknown }).descricao) ?? '' });
  }
  return result;
}

function isoDate(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^\d{4}-\d{2}-\d{2}$/u.test(trimmed) ? trimmed : undefined;
}

function digitsOnly(value: unknown, minLength: number, maxLength: number): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const digits = String(value).replace(/\D/gu, '');
  return digits.length >= minLength && digits.length <= maxLength ? digits : undefined;
}

function safeEmail(value: unknown): string | undefined {
  const text = safeText(value, 254)?.toLowerCase();
  return text && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(text) ? text : undefined;
}

function safeText(value: unknown, maxLength = MAX_TEXT_LENGTH): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = Array.from(value, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127 ? ' ' : character;
  }).join('').replace(/\s+/gu, ' ').trim();
  return normalized ? normalized.slice(0, maxLength) : undefined;
}
