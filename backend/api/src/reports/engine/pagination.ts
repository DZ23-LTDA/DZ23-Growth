import { sql } from 'drizzle-orm';

import { ReportEngineError } from './report-envelope.js';

import type { SQL } from 'drizzle-orm';

/*
 * F6-B2 (REQ-F6-030): paginação estável dos relatórios. Página a partir de 1, até 500 linhas (`501` →
 * `400 REPORT_PAGE_INVALID`); ordem TOTAL: as chaves do relatório e, no fim, o `id` (ou a chave do grupo) — duas linhas
 * com o mesmo instante voltam sempre na mesma ordem, em memória e no SQL.
 */

export const MAX_REPORT_PAGE_SIZE = 500;
export const DEFAULT_REPORT_PAGE_SIZE = 50;
/** Teto da página pedida (100.000 páginas): número maior que isso é engano, não consulta. */
const MAX_PAGE = 100_000;

export interface PageRequest { page: number; pageSize: number; cursor?: readonly string[] | undefined }

function positiveInteger(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  const text = Array.isArray(value) ? undefined : typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,9}$/u.test(text.trim())) return null;
  const parsed = Number(text.trim());
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

/** `page`/`pageSize` da consulta (texto ou número); fora do formato ou do limite → `REPORT_PAGE_INVALID` (400). */
export function parsePageRequest(raw: { page?: unknown; pageSize?: unknown }, maxPageSize: number = MAX_REPORT_PAGE_SIZE): PageRequest {
  const limit = Math.min(Math.max(1, Math.trunc(maxPageSize)), MAX_REPORT_PAGE_SIZE);
  const page = positiveInteger(raw.page, 1);
  const pageSize = positiveInteger(raw.pageSize, Math.min(DEFAULT_REPORT_PAGE_SIZE, limit));
  if (page === null || page > MAX_PAGE || pageSize === null || pageSize > limit) {
    throw new ReportEngineError('REPORT_PAGE_INVALID', { maxPageSize: limit });
  }
  return { page, pageSize };
}

/** Janela do SQL (`LIMIT`/`OFFSET`) da página; com cursor (`cursor.ts`) a posição é a chave da última linha, sem `OFFSET`. */
export function pageWindow(request: PageRequest): { limit: number; offset: number; after?: readonly string[] } {
  if (request.cursor !== undefined) return { limit: request.pageSize, offset: 0, after: request.cursor };
  return { limit: request.pageSize, offset: (request.page - 1) * request.pageSize };
}

export type SortDirection = 'asc' | 'desc';
export interface SortKey<Row> { key: keyof Row & string; direction: SortDirection }

type Comparable = string | number | bigint | boolean | null | undefined;

const isNullish = (value: Comparable): value is null | undefined => value === null || value === undefined;
const isNumeric = (value: Comparable): value is number | bigint => typeof value === 'number' || typeof value === 'bigint';

/**
 * Comparação determinística de dois valores PRESENTES: número e `bigint` pelo valor (inclusive misturados — dinheiro em
 * centavos pode chegar como `bigint`); o resto como texto por código (não pela língua do servidor).
 */
function compareValues(left: Exclude<Comparable, null | undefined>, right: Exclude<Comparable, null | undefined>): number {
  if (left === right) return 0;
  if (isNumeric(left) && isNumeric(right)) return left < right ? -1 : left > right ? 1 : 0;
  const a = String(left);
  const b = String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Nulo sempre por último, nas duas direções (FIX-F6-W2: o sinal da direção não vale para o nulo). */
function compareWithDirection(left: Comparable, right: Comparable, direction: SortDirection): number {
  if (isNullish(left) || isNullish(right)) return isNullish(left) === isNullish(right) ? 0 : isNullish(left) ? 1 : -1;
  const order = compareValues(left, right);
  return direction === 'asc' ? order : -order;
}

/**
 * Ordem total em memória: as chaves pedidas (nulo sempre por último) e, no fim, o `idKey` em ordem crescente
 * (desempate). Não muda a lista recebida.
 */
export function sortRowsStable<Row extends Record<string, unknown>>(rows: readonly Row[], keys: ReadonlyArray<SortKey<Row>>, idKey: keyof Row & string): Row[] {
  return [...rows].sort((left, right) => {
    for (const { key, direction } of keys) {
      const order = compareWithDirection(left[key] as Comparable, right[key] as Comparable, direction);
      if (order !== 0) return order;
    }
    return compareWithDirection(left[idKey] as Comparable, right[idKey] as Comparable, 'asc');
  });
}

/** A página das linhas já ordenadas, com o total de linhas. */
export function pageOf<Row>(rows: readonly Row[], request: PageRequest): { rows: Row[]; page: { page: number; pageSize: number; total: number } } {
  const { limit, offset } = pageWindow(request);
  return { rows: rows.slice(offset, offset + limit), page: { page: request.page, pageSize: request.pageSize, total: rows.length } };
}

/** `ORDER BY` total para o SQL dos leitores: as expressões do relatório e, por último, o id (crescente). */
export function stableOrderBy(parts: readonly SQL[], idColumn: SQL): SQL {
  return sql.join([...parts, sql`${idColumn} ASC`], sql`, `);
}
