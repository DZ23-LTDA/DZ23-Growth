import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

import { MAX_MONEY_CENTS, MoneyError, adjustByBp } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';

import type { CatalogItemType, KitPricing } from '../../catalog/catalog.types.js';

/**
 * F2-B4: reajuste de preço em lote — regras puras (sem banco nem rota).
 *
 * Valor do reajuste (inteiro, regra global de dinheiro da F2):
 *   - percentual: pontos-base (1000 = +10 %; -1000 = -10 %), de -99,99 % a +1000 %; NBR 5891 sobre o preço FINAL, empate → par
 *     (A3; F3-ARRED; F3-FIX9: o mesmo `adjustByBp` da lista percentual — os dois dão o mesmo preço em todo empate);
 *   - somar: centavos (negativo reduz); preço que ficaria negativo → PRICE_ADJUSTMENT_NEGATIVE;
 *   - definir: centavos, maior que zero.
 * Arredondamento depois da conta: `final_90`/`final_99` mantêm os reais e trocam os centavos
 * (R$ 10,89 → R$ 10,90; R$ 10,95 → R$ 10,90); `inteiro` vai ao real mais próximo, NBR 5891 (F3-FIX9, L-11: empate → real
 * par; R$ 10,50 → R$ 10,00; R$ 11,50 → R$ 12,00). F3-FIX10: preço positivo nunca vira R$ 0,00 no `inteiro` — piso de
 * R$ 1,00 (R$ 0,50 → R$ 1,00; R$ 0,00 continua R$ 0,00).
 *
 * A prévia devolve um token assinado (HMAC-SHA-256) que guarda o filtro, o reajuste e o hash dos
 * preços atuais, vale 10 minutos e só serve para a mesma empresa e a mesma pessoa. Sem estado no
 * servidor: o token sobrevive a reinício e funciona com mais de uma instância da API.
 */
export const PRICE_ADJUSTMENT_MAX_ITEMS = 5000;
export const PRICE_ADJUSTMENT_TOKEN_TTL_MS = 10 * 60 * 1000;
export const PRICE_ADJUSTMENT_MODES = ['percentual', 'somar', 'definir'] as const;
export const PRICE_ADJUSTMENT_ROUNDINGS = ['nenhum', 'final_90', 'final_99', 'inteiro'] as const;
const MIN_PERCENT_BP = -9999;
const MAX_PERCENT_BP = 100_000;

export type PriceAdjustmentMode = (typeof PRICE_ADJUSTMENT_MODES)[number];
export type PriceAdjustmentRounding = (typeof PRICE_ADJUSTMENT_ROUNDINGS)[number];

export interface PriceAdjustmentFilter {
  categoryId?: string;
  itemIds?: string[];
  type?: CatalogItemType;
}

export interface PriceAdjustmentRule {
  mode: PriceAdjustmentMode;
  value: number;
  rounding: PriceAdjustmentRounding;
}

export interface PriceAdjustmentRequest extends PriceAdjustmentRule {
  filter: PriceAdjustmentFilter;
}

/** Item candidato ao reajuste (lido do catálogo, só da empresa). */
export interface PriceAdjustmentTarget {
  id: string;
  name: string;
  type: CatalogItemType;
  salePriceCents: number;
  kitPricing: KitPricing | null;
}

export interface PriceAdjustmentRow {
  id: string;
  name: string;
  beforeCents: number;
  afterCents: number;
}

export interface PriceAdjustmentTokenPayload extends PriceAdjustmentRequest {
  tenantId: string;
  companyId: string;
  actorId: string;
  /** Hash dos preços atuais das linhas da prévia (`priceRowsHash`). */
  hash: string;
  count: number;
  /** Fim da validade, em milissegundos desde 1970. */
  expiresAt: number;
}

export type PriceAdjustmentErrorCode =
  | 'PRICE_ADJUSTMENT_INVALID'
  | 'PRICE_ADJUSTMENT_NEGATIVE'
  | 'PRICE_ADJUSTMENT_OUT_OF_RANGE'
  | 'PRICE_ADJUSTMENT_TOO_LARGE'
  | 'PRICE_ADJUSTMENT_TOKEN_INVALID'
  | 'PRICE_ADJUSTMENT_EXPIRED'
  | 'PRICE_ADJUSTMENT_STALE';

const ERRORS: Readonly<Record<PriceAdjustmentErrorCode, { status: number; message: string }>> = {
  PRICE_ADJUSTMENT_INVALID: {
    status: 422,
    message: 'Reajuste inválido. Use percentual em pontos-base (1000 = 10 %, acima de -100 %), somar em centavos diferente de zero ou definir um preço maior que zero, e um arredondamento da lista.',
  },
  PRICE_ADJUSTMENT_NEGATIVE: { status: 422, message: 'Com este reajuste algum preço ficaria negativo. Diminua o valor a subtrair ou filtre os itens.' },
  PRICE_ADJUSTMENT_OUT_OF_RANGE: { status: 422, message: 'Com este reajuste algum preço passaria do limite aceito. Use um valor menor.' },
  PRICE_ADJUSTMENT_TOO_LARGE: { status: 422, message: `O reajuste em lote aceita até ${PRICE_ADJUSTMENT_MAX_ITEMS} itens. Filtre por categoria ou tipo e faça em partes.` },
  PRICE_ADJUSTMENT_TOKEN_INVALID: { status: 400, message: 'Esta prévia não vale para você nesta empresa. Gere a prévia de novo.' },
  PRICE_ADJUSTMENT_EXPIRED: { status: 409, message: 'A prévia venceu (vale 10 minutos). Gere a prévia de novo.' },
  PRICE_ADJUSTMENT_STALE: { status: 409, message: 'Os preços mudaram. Gere a prévia de novo.' },
};

/** Erro do reajuste com `{ code, message }` e o status HTTP (o tratador de erros usa `statusCode`). */
export class PriceAdjustmentError extends Error {
  readonly statusCode: number;
  readonly expose = true;

  constructor(readonly code: PriceAdjustmentErrorCode) {
    super(ERRORS[code].message);
    this.name = 'PriceAdjustmentError';
    this.statusCode = ERRORS[code].status;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ITEM_TYPES: readonly CatalogItemType[] = ['produto', 'servico', 'kit'];

/** Confere e normaliza o pedido (filtro + reajuste). Qualquer coisa fora da regra: PRICE_ADJUSTMENT_INVALID. */
export function parsePriceAdjustmentRequest(raw: unknown): PriceAdjustmentRequest {
  if (!isPlainObject(raw)) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
  const allowed = new Set(['filter', 'mode', 'value', 'rounding']);
  if (Object.keys(raw).some((name) => !allowed.has(name))) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
  const rule = parseRule(raw);
  return { filter: parseFilter(raw.filter), ...rule };
}

function parseRule(raw: Record<string, unknown>): PriceAdjustmentRule {
  const { mode, value, rounding } = raw;
  if (!(PRICE_ADJUSTMENT_MODES as readonly unknown[]).includes(mode)) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
  if (!(PRICE_ADJUSTMENT_ROUNDINGS as readonly unknown[]).includes(rounding)) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value === 0) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
  if (mode === 'percentual' && (value < MIN_PERCENT_BP || value > MAX_PERCENT_BP)) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
  if (mode === 'somar' && Math.abs(value) > MAX_MONEY_CENTS) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
  if (mode === 'definir' && (value <= 0 || value > MAX_MONEY_CENTS)) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
  return { mode: mode as PriceAdjustmentMode, value, rounding: rounding as PriceAdjustmentRounding };
}

function parseFilter(raw: unknown): PriceAdjustmentFilter {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
  const allowed = new Set(['categoryId', 'itemIds', 'type']);
  if (Object.keys(raw).some((name) => !allowed.has(name))) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
  const filter: PriceAdjustmentFilter = {};
  if (raw.categoryId !== undefined) {
    if (typeof raw.categoryId !== 'string' || !UUID_PATTERN.test(raw.categoryId)) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
    filter.categoryId = raw.categoryId.toLowerCase();
  }
  if (raw.itemIds !== undefined) {
    if (!Array.isArray(raw.itemIds) || raw.itemIds.length === 0 || raw.itemIds.length > PRICE_ADJUSTMENT_MAX_ITEMS
      || raw.itemIds.some((id) => typeof id !== 'string' || !UUID_PATTERN.test(id))) {
      throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
    }
    filter.itemIds = [...new Set((raw.itemIds as string[]).map((id) => id.toLowerCase()))];
  }
  if (raw.type !== undefined) {
    if (!(ITEM_TYPES as readonly unknown[]).includes(raw.type)) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_INVALID');
    filter.type = raw.type as CatalogItemType;
  }
  return filter;
}

/** Arredondamento do preço já reajustado. */
export function applyRounding(cents: number, rounding: PriceAdjustmentRounding): number {
  if (rounding === 'nenhum') return cents;
  const reais = Math.floor(cents / 100);
  if (rounding === 'final_90') return reais * 100 + 90;
  if (rounding === 'final_99') return reais * 100 + 99;
  const rounded = Number(divideRoundHalfEven(BigInt(cents), 100n)) * 100;
  // F3-FIX10 (decisão do coordenador; ADR-0001 L-11): preço positivo nunca vira R$ 0,00 — piso de R$ 1,00.
  return cents > 0 && rounded === 0 ? 100 : rounded;
}

/** Preço novo de um item. Lança PRICE_ADJUSTMENT_NEGATIVE ou _OUT_OF_RANGE. */
export function adjustedPriceCents(beforeCents: number, rule: PriceAdjustmentRule): number {
  let raw: number;
  if (rule.mode === 'definir') raw = rule.value;
  else if (rule.mode === 'somar') raw = beforeCents + rule.value;
  else {
    try {
      raw = adjustByBp(beforeCents, rule.value);
    } catch (error) {
      if (error instanceof MoneyError) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_OUT_OF_RANGE');
      throw error;
    }
  }
  if (raw < 0) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_NEGATIVE');
  const rounded = applyRounding(raw, rule.rounding);
  if (rounded > MAX_MONEY_CENTS) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_OUT_OF_RANGE');
  return rounded;
}

/**
 * Linhas da prévia, na ordem recebida. Kit com preço "soma" fica de fora: o preço dele é a soma dos
 * itens do kit e o catálogo recalcula a cada gravação.
 */
export function buildPriceAdjustmentRows(targets: readonly PriceAdjustmentTarget[], rule: PriceAdjustmentRule): PriceAdjustmentRow[] {
  const adjustable = targets.filter((target) => !(target.type === 'kit' && target.kitPricing === 'soma'));
  if (adjustable.length > PRICE_ADJUSTMENT_MAX_ITEMS) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_TOO_LARGE');
  return adjustable.map((target) => ({
    id: target.id,
    name: target.name,
    beforeCents: target.salePriceCents,
    afterCents: adjustedPriceCents(target.salePriceCents, rule),
  }));
}

/** Hash dos preços atuais (id e preço), independente da ordem das linhas. */
export function priceRowsHash(rows: ReadonlyArray<{ id: string; beforeCents: number }>): string {
  const canonical = rows.map((row) => `${row.id.toLowerCase()}:${row.beforeCents}`).sort().join('\n');
  return createHash('sha256').update(`dz23-catalog-price-adjustment/1\n${canonical}`).digest('hex');
}

/** Empresa e pessoa a que a prévia (e a aplicação) ficam presas. */
export interface PriceAdjustmentBinding {
  tenantId: string;
  companyId: string;
  actorId: string;
}

const TOKEN_KEY_LABEL = 'dz23-catalog-price-adjustment-token/2';
const IDEMPOTENCY_LABEL = 'dz23-catalog-price-adjustment-idempotency/2';

/**
 * Chave HMAC do token: HKDF-SHA-256 do segredo do servidor (nunca o segredo cru), com inquilino,
 * empresa e pessoa no `info`. Token de outra empresa ou de outra pessoa não confere a assinatura.
 * O corpo assinado não leva identificadores de pessoa: a ligação fica toda na chave.
 */
export function priceAdjustmentTokenKey(serverSecret: string, binding: PriceAdjustmentBinding): Buffer {
  return Buffer.from(hkdfSync('sha256', serverSecret, TOKEN_KEY_LABEL, bindingInfo(binding), 32));
}

/**
 * Chave de idempotência da aplicação (vai em `record_id` da trilha e no lock): HKDF-SHA-256 de
 * inquilino + empresa + PESSOA + chave do cliente. A mesma chave de outra pessoa é outra aplicação.
 * Identificador opaco, não hash de senha.
 */
export function priceAdjustmentIdempotencyHash(binding: PriceAdjustmentBinding, idempotencyKey: string): string {
  return Buffer.from(hkdfSync('sha256', Buffer.from(idempotencyKey, 'utf8'), IDEMPOTENCY_LABEL, bindingInfo(binding), 32)).toString('hex');
}

export function signPriceAdjustmentToken(payload: PriceAdjustmentTokenPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(signedFields(payload)), 'utf8').toString('base64url');
  return `${body}.${signature(body, secret, payload)}`;
}

/**
 * Confere assinatura (presa à empresa e à pessoa) e o formato, sem olhar a validade. Serve para
 * conferir o token antes de responder uma repetição já aplicada. Assinatura errada, de outra
 * empresa ou de outra pessoa: PRICE_ADJUSTMENT_TOKEN_INVALID.
 */
export function readPriceAdjustmentToken(token: unknown, secret: string, context: PriceAdjustmentBinding): PriceAdjustmentTokenPayload {
  if (typeof token !== 'string' || token.length > 1_000_000) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_TOKEN_INVALID');
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_TOKEN_INVALID');
  const [body, given] = parts as [string, string];
  const expected = Buffer.from(signature(body, secret, context), 'utf8');
  const received = Buffer.from(given, 'utf8');
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_TOKEN_INVALID');
  let signed: unknown;
  try {
    signed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new PriceAdjustmentError('PRICE_ADJUSTMENT_TOKEN_INVALID');
  }
  if (!isPlainObject(signed) || typeof signed.expiresAt !== 'number' || typeof signed.hash !== 'string') {
    throw new PriceAdjustmentError('PRICE_ADJUSTMENT_TOKEN_INVALID');
  }
  const fields = signed as unknown as SignedFields;
  return { tenantId: context.tenantId, companyId: context.companyId, actorId: context.actorId, ...fields };
}

/**
 * Confere assinatura, empresa, pessoa e validade. Assinatura errada, de outra empresa ou de outra
 * pessoa: PRICE_ADJUSTMENT_TOKEN_INVALID; passou dos 10 minutos: PRICE_ADJUSTMENT_EXPIRED.
 */
export function verifyPriceAdjustmentToken(
  token: unknown,
  secret: string,
  context: PriceAdjustmentBinding,
  nowMs: number,
): PriceAdjustmentTokenPayload {
  const payload = readPriceAdjustmentToken(token, secret, context);
  assertPriceAdjustmentTokenFresh(payload, nowMs);
  return payload;
}

/** Passou dos 10 minutos da prévia: PRICE_ADJUSTMENT_EXPIRED. */
export function assertPriceAdjustmentTokenFresh(payload: Pick<PriceAdjustmentTokenPayload, 'expiresAt'>, nowMs: number): void {
  if (nowMs > payload.expiresAt) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_EXPIRED');
}

type SignedFields = Omit<PriceAdjustmentTokenPayload, keyof PriceAdjustmentBinding>;

/** Só os campos da prévia (filtro, reajuste, hash, contagem, validade) — nada da pessoa. */
function signedFields(payload: PriceAdjustmentTokenPayload): SignedFields {
  return {
    filter: payload.filter,
    mode: payload.mode,
    value: payload.value,
    rounding: payload.rounding,
    hash: payload.hash,
    count: payload.count,
    expiresAt: payload.expiresAt,
  };
}

function bindingInfo(binding: PriceAdjustmentBinding): Buffer {
  return Buffer.from(JSON.stringify([binding.tenantId, binding.companyId, binding.actorId]), 'utf8');
}

function signature(body: string, secret: string, binding: PriceAdjustmentBinding): string {
  return createHmac('sha256', priceAdjustmentTokenKey(secret, binding)).update(body).digest('base64url');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
