import { MAX_MONEY_CENTS } from '../../../shared/src/money.js';

import {
  COMMISSION_BASES,
  COMMISSION_RULE_SCOPES,
  MAX_ADJUSTMENT_BP,
  MAX_COMMISSION_BP,
  MAX_PRICE_LIST_ITEMS,
  MIN_ADJUSTMENT_BP_EXCLUSIVE,
  PRICE_LIST_APPLIES_TO,
  PRICE_LIST_KINDS,
  PricingError,
} from './pricing.types.js';

import type {
  CommissionRule,
  PriceListRule,
  PriceListItem,
  PricingErrorCode,
  Salesperson,
} from './pricing.types.js';

/*
 * F2-C1: regras de forma das tabelas de preço, vendedores e regras de comissão — as mesmas dos
 * CHECKs da migração 000600, para o repositório em memória recusar igual ao banco e o Drizzle
 * recusar antes de chegar nele (o banco continua sendo a última linha).
 */

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** `AAAA-MM-DD` de um dia que existe (2026-02-30 não). */
export function isValidDate(value: string): boolean {
  const match = typeof value === 'string' ? DATE_PATTERN.exec(value) : null;
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function assertDate(value: string): void {
  if (!isValidDate(value)) throw new PricingError('PRICING_DATE_INVALID');
}

/** Vale na data `on` (validade inclusiva nas duas pontas; sem data = aberta). */
export function isWithinValidity(on: string, validFrom?: string, validTo?: string): boolean {
  return (validFrom === undefined || validFrom <= on) && (validTo === undefined || on <= validTo);
}

export function isUuid(value: string): boolean {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function check(condition: boolean, code: PricingErrorCode): void {
  if (!condition) throw new PricingError(code);
}

function validity(validFrom?: string, validTo?: string): void {
  if (validFrom !== undefined) assertDate(validFrom);
  if (validTo !== undefined) assertDate(validTo);
  check(validFrom === undefined || validTo === undefined || validFrom <= validTo, 'PRICING_VALIDITY_INVALID');
}

function text(value: string | undefined, min: number, max: number): boolean {
  return value === undefined || (typeof value === 'string' && value.trim().length >= min && value.length <= max);
}

function optionalUuid(value: string | undefined, code: PricingErrorCode): void {
  check(value === undefined || isUuid(value), code);
}

export function validatePriceListHeader(list: Omit<PriceListRule, 'items'>): void {
  check(isUuid(list.id), 'PRICING_ID_INVALID');
  check(typeof list.name === 'string' && text(list.name, 1, 120), 'PRICE_LIST_INVALID');
  check((PRICE_LIST_KINDS as readonly string[]).includes(list.kind), 'PRICE_LIST_INVALID');
  check((PRICE_LIST_APPLIES_TO as readonly string[]).includes(list.appliesTo), 'PRICE_LIST_INVALID');
  check(typeof list.active === 'boolean', 'PRICE_LIST_INVALID');
  if (list.kind === 'percentual') {
    check(
      Number.isSafeInteger(list.adjustmentBp)
        && list.adjustmentBp! > MIN_ADJUSTMENT_BP_EXCLUSIVE
        && list.adjustmentBp! <= MAX_ADJUSTMENT_BP,
      'PRICE_LIST_INVALID',
    );
  } else {
    check(list.adjustmentBp === undefined, 'PRICE_LIST_INVALID');
  }
  validity(list.validFrom, list.validTo);
}

export function validatePriceListItems(items: readonly PriceListItem[]): void {
  check(items.length <= MAX_PRICE_LIST_ITEMS, 'PRICE_LIST_TOO_MANY_ITEMS');
  const seen = new Set<string>();
  for (const item of items) {
    check(isUuid(item.itemId), 'PRICE_LIST_INVALID');
    optionalUuid(item.variantId, 'PRICE_LIST_INVALID');
    check(Number.isSafeInteger(item.priceCents) && item.priceCents >= 0 && item.priceCents <= MAX_MONEY_CENTS, 'PRICE_LIST_INVALID');
    const key = `${item.itemId.toLowerCase()}|${item.variantId?.toLowerCase() ?? ''}`;
    check(!seen.has(key), 'PRICE_LIST_ITEM_DUPLICATE');
    seen.add(key);
  }
}

export function validateSalesperson(person: Salesperson): void {
  check(isUuid(person.id), 'PRICING_ID_INVALID');
  check(typeof person.name === 'string' && text(person.name, 1, 120), 'SALESPERSON_INVALID');
  check(text(person.userId, 1, 200), 'SALESPERSON_INVALID');
  check(person.email === undefined || (text(person.email, 3, 254) && person.email.indexOf('@') > 0), 'SALESPERSON_INVALID');
  check(
    person.defaultCommissionBp === undefined
      || (Number.isSafeInteger(person.defaultCommissionBp) && person.defaultCommissionBp >= 0 && person.defaultCommissionBp <= MAX_COMMISSION_BP),
    'SALESPERSON_INVALID',
  );
  check(typeof person.active === 'boolean', 'SALESPERSON_INVALID');
  check(text(person.legacySource, 1, 100), 'SALESPERSON_INVALID');
}

export function validateCommissionRule(rule: CommissionRule): void {
  check(isUuid(rule.id), 'PRICING_ID_INVALID');
  check(rule.salespersonId === null || isUuid(rule.salespersonId), 'COMMISSION_RULE_SALESPERSON_NOT_FOUND');
  check((COMMISSION_RULE_SCOPES as readonly string[]).includes(rule.scope), 'COMMISSION_RULE_INVALID');
  check((COMMISSION_BASES as readonly string[]).includes(rule.base), 'COMMISSION_RULE_INVALID');
  optionalUuid(rule.categoryId, 'COMMISSION_RULE_INVALID');
  optionalUuid(rule.itemId, 'COMMISSION_RULE_INVALID');
  const target = rule.scope === 'geral'
    ? rule.categoryId === undefined && rule.itemId === undefined
    : rule.scope === 'categoria'
      ? rule.categoryId !== undefined && rule.itemId === undefined
      : rule.itemId !== undefined && rule.categoryId === undefined;
  check(target, 'COMMISSION_RULE_INVALID');
  check(Number.isSafeInteger(rule.percentBp) && rule.percentBp >= 0 && rule.percentBp <= MAX_COMMISSION_BP, 'COMMISSION_RULE_INVALID');
  check(typeof rule.active === 'boolean', 'COMMISSION_RULE_INVALID');
  check(text(rule.legacySource, 1, 100), 'COMMISSION_RULE_INVALID');
  validity(rule.validFrom, rule.validTo);
}

/**
 * Aplica um patch em que `null` limpa o campo e `undefined` mantém; campos em `keepNull` guardam
 * o `null` (ex.: `salespersonId: null` = regra para todos).
 */
export function applyPatch<T extends object>(current: T, patch: object, keepNull: readonly string[] = []): T {
  const next: Record<string, unknown> = { ...(current as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null && !keepNull.includes(key)) delete next[key];
    else next[key] = value;
  }
  return next as T;
}
