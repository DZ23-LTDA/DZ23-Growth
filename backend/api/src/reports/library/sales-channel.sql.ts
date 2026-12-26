import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { SalesOrigin } from '../../../../shared/src/sales.js';

/* Apoio de SQL dos leitores do relatório de vendas por canal (somas, linhas e devoluções): só leitura, valores sempre como parâmetro. */

/** Origem das vendas do PDV espelhadas em Vendas (`pos/pos-sales.bridge.ts`). */
export const POS_MIRROR_ORIGIN: SalesOrigin = 'pdv';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** bigint do Postgres (texto) → inteiro seguro; nunca `Number` de `numeric` de dinheiro. */
export function safeInt(value: unknown, label: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`REPORT_SALES_INTEGER_OUT_OF_RANGE:${label}`);
}

export const rowsOf = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;

/** Unidade de quem vê: sem unidade sempre; com unidade, só as da lista (lista vazia = só sem unidade, nunca "sem filtro"). */
export function unitFilter(column: SQL, scope: { businessUnitIds: readonly string[] }): SQL {
  const units = [...new Set(scope.businessUnitIds)].filter((id) => UUID.test(id)).map((id) => id.toLowerCase());
  if (units.length === 0) return sql`${column} IS NULL`;
  const array = sql`ARRAY[${sql.join(units.map((id) => sql`${id}`), sql`, `)}]::uuid[]`;
  return sql`(${column} IS NULL OR ${column} = ANY (${array}))`;
}
