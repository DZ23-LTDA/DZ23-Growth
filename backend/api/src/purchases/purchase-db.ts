import { assertSafeCents } from '../../../shared/src/money.js';
import { numericToQtyMilli, quantityToDecimalString } from '../../../shared/src/quantity.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/index.js';

/**
 * F5-C1: pontes entre as colunas do banco e os inteiros do domínio de compras, sem float:
 * - `bigint` de centavos chega como texto (`::text` no SELECT) e vira inteiro seguro;
 * - `numeric(15,3)` de quantidade chega como texto e vira milésimos (`quantity.ts`, A5);
 * - `numeric(10,4)` do fator de conversão chega como texto e vira décimos de milésimo (×10⁴);
 * - `date` chega como texto (`::text`) e `timestamptz` como `Date` ou texto, devolvido em ISO-8601 (UTC).
 */
export type DbRow = Record<string, unknown>;

export async function queryRows(tx: DatabaseTransaction, query: SQL): Promise<DbRow[]> {
  const result = await tx.execute(query);
  return result.rows as DbRow[];
}

export function centsOf(value: unknown): number {
  const text = typeof value === 'number' ? String(value) : String(value ?? '');
  if (!/^-?\d+$/u.test(text)) throw new Error('PURCHASE_DB_CENTS_INVALID');
  return assertSafeCents(Number(text));
}

export function qtyOf(value: unknown): number {
  return numericToQtyMilli(String(value ?? ''));
}

export const qtyText = (qtyMilli: number): string => quantityToDecimalString(qtyMilli);

const FACTOR_PATTERN = /^(\d+)(?:\.(\d+))?$/u;

/** "12.0000" → 120000; "0.5" → 5000. Mais de 4 casas significativas → erro (nunca arredonda calado). */
export function factor4Of(value: unknown): number {
  const match = FACTOR_PATTERN.exec(String(value ?? ''));
  if (!match) throw new Error('PURCHASE_DB_FACTOR_INVALID');
  const decimals = (match[2] ?? '').padEnd(4, '0');
  if (decimals.length > 4 && /[1-9]/u.test(decimals.slice(4))) throw new Error('PURCHASE_DB_FACTOR_PRECISION');
  const result = Number(BigInt(match[1]!) * 10_000n + BigInt(decimals.slice(0, 4)));
  if (!Number.isSafeInteger(result)) throw new Error('PURCHASE_DB_FACTOR_INVALID');
  return result;
}

/** 120000 → "12.0000". */
export function factor4Text(factor4: number): string {
  if (!Number.isSafeInteger(factor4) || factor4 <= 0) throw new Error('PURCHASE_FACTOR_INVALID');
  const integer = Math.trunc(factor4 / 10_000);
  const decimals = String(factor4 % 10_000).padStart(4, '0');
  return `${integer}.${decimals}`;
}

export function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

export function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

export function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
