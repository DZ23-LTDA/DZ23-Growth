import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { ReportEngineError } from './report-envelope.js';
import { stableOrderBy } from './pagination.js';

import type { SQL } from 'drizzle-orm';
import type { KeysetKind } from '../types.js';
import type { SortDirection } from './pagination.js';

/*
 * F6-FECHO-REQ (REQ-F6-031): paginação por chave das listas de detalhe. A página seguinte começa DEPOIS da última linha vista (os
 * valores do ORDER BY + o id), e não numa contagem de linhas: linha criada ou apagada entre uma página e outra não faz repetir nem
 * pular. `page` continua aceito: com `cursor`, ele é só o número mostrado.
 *
 * - O cursor é opaco para quem chama: base64url de { versão, relatório, impressão digital, valores }. A impressão digital junta
 *   empresa, relatório, período e filtros; de outra consulta → 400 REPORT_CURSOR_INVALID.
 * - Ele não é segredo nem dá acesso: a consulta inteira (RLS, empresa, dono, unidade, filtros) vale igual com ou sem ele. Um cursor
 *   forjado só muda a posição. Por isso cada valor é conferido pelo tipo antes de chegar ao SQL: nunca vira erro do banco (500).
 * - Os valores saem do próprio banco em texto exato (instante com microssegundos): arredondar repetiria ou pularia linha.
 */

export interface KeysetKey { expression: SQL; direction: SortDirection; kind: KeysetKind }
/** Linha que pode ser a última da página: `nextKey` só vem na última, e só quando existe outra depois. */
export interface KeysetRow { nextKey?: string[] | undefined }

const VERSION = 1;
const MAX_CURSOR_LENGTH = 6_000;
const MAX_TEXT_LENGTH = 4_000;
const CAST: Readonly<Record<KeysetKind, string>> = Object.freeze({ instante: 'timestamptz', data: 'date', texto: 'text', inteiro: 'integer', booleano: 'boolean', uuid: 'uuid' });

/** Dia que existe no calendário, do ano 100 em diante (antes disso é engano, e o `Date` lê outro século). */
function isDay(text: string): boolean {
  if (!/^(?!00)\d{4}-\d{2}-\d{2}$/u.test(text)) return false;
  const at = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === text;
}

const VALID: Readonly<Record<KeysetKind, (value: string) => boolean>> = Object.freeze({
  instante: (value: string) => /^.{10}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/u.test(value) && isDay(value.slice(0, 10)),
  data: isDay,
  texto: (value: string) => value.length <= MAX_TEXT_LENGTH && !value.includes('\u0000'),
  inteiro: (value: string) => /^-?\d{1,10}$/u.test(value) && Number(value) >= -2_147_483_648 && Number(value) <= 2_147_483_647,
  booleano: (value: string) => value === 'true' || value === 'false',
  uuid: (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value),
});
const isKey = (values: unknown, keyset: readonly KeysetKind[]): values is string[] =>
  Array.isArray(values) && values.length === keyset.length && values.every((value, index) => typeof value === 'string' && VALID[keyset[index]!](value));

type CursorScope = { tenantId: string; companyId: string };
/** O que não muda QUAL é a lista: a posição, o tamanho da página e a comparação. */
const NOT_THE_LIST = new Set(['page', 'pageSize', 'comparison', 'cursor']);

function fingerprint(scope: CursorScope, reportKey: string, filters: object): string {
  const own = Object.entries(filters).filter(([key, value]) => !NOT_THE_LIST.has(key) && value !== undefined).sort(([left], [right]) => (left < right ? -1 : 1));
  return createHash('sha256').update(JSON.stringify([scope.tenantId, scope.companyId, reportKey, own])).digest('hex').slice(0, 32);
}

/** `nextCursor` da página: `null` quando não há outra; `undefined` quando há, mas a chave não cabe num cursor (segue pelo número). */
export function nextCursorOf(scope: CursorScope, reportKey: string, keyset: readonly KeysetKind[], filters: object, key: readonly string[] | undefined): string | null | undefined {
  if (key === undefined) return null;
  if (!isKey(key, keyset)) return undefined;
  const cursor = Buffer.from(JSON.stringify({ v: VERSION, r: reportKey, f: fingerprint(scope, reportKey, filters), k: key }), 'utf8').toString('base64url');
  return cursor.length <= MAX_CURSOR_LENGTH ? cursor : undefined;
}

/** Os valores do cursor recebido, conferidos. Qualquer coisa fora do que esta lista gerou → 400, antes de abrir a transação. */
export function readCursor(scope: CursorScope, reportKey: string, keyset: readonly KeysetKind[] | undefined, filters: object, raw: unknown): string[] {
  const invalid = (reason: string) => new ReportEngineError('REPORT_CURSOR_INVALID', { reason });
  if (keyset === undefined) throw invalid('relatorio_sem_cursor');
  if (typeof raw !== 'string' || raw.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/u.test(raw)) throw invalid('formato');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalid('formato');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw invalid('formato');
  const { v, r, f, k } = parsed as Record<string, unknown>;
  if (v !== VERSION || r !== reportKey || f !== fingerprint(scope, reportKey, filters)) throw invalid('outra_consulta');
  if (!isKey(k, keyset)) throw invalid('valores');
  return k;
}

/* ------------------------------------------------------------------------------------------------
 * SQL dos leitores. As colunas da chave são obrigatórias no banco (NOT NULL) e o último item é o id.
 * ---------------------------------------------------------------------------------------------- */

export const keysetKinds = (keys: readonly KeysetKey[]): KeysetKind[] => keys.map((key) => key.kind);

/** `ORDER BY` da lista, a mesma ordem que `keysetAfter` continua. */
export function keysetOrderBy(keys: readonly KeysetKey[]): SQL {
  return stableOrderBy(keys.slice(0, -1).map(({ expression, direction }) => sql`${expression} ${sql.raw(direction === 'asc' ? 'ASC' : 'DESC')}`), keys.at(-1)!.expression);
}

/** A chave da linha em texto exato (coluna `chave`, um `text[]`). */
export function keysetColumn(keys: readonly KeysetKey[]): SQL {
  const text = ({ expression, kind }: KeysetKey): SQL => (kind === 'instante' ? sql`pg_catalog.to_char(${expression} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
    : kind === 'data' ? sql`pg_catalog.to_char(${expression}, 'YYYY-MM-DD')` : sql`(${expression})::text`);
  return sql`ARRAY[${sql.join(keys.map(text), sql`, `)}] AS chave`;
}

/** Só as linhas depois da chave (direções misturadas); sem chave → sem corte. */
export function keysetAfter(keys: readonly KeysetKey[], values: readonly string[] | undefined): SQL {
  if (values === undefined) return sql`TRUE`;
  const from = (index: number): SQL => {
    const { expression, direction, kind } = keys[index]!;
    const value = sql`${values[index]!}::${sql.raw(CAST[kind])}`;
    const beyond = direction === 'asc' ? sql`${expression} > ${value}` : sql`${expression} < ${value}`;
    return index === keys.length - 1 ? beyond : sql`(${beyond} OR (${expression} = ${value} AND ${from(index + 1)}))`;
  };
  return from(0);
}

/** O leitor pede uma linha a mais (`limit + 1`): ela sai da página e só diz que existe continuação. */
export function keysetPage<Row extends object>(rows: ReadonlyArray<Record<string, unknown>>, limit: number, read: (row: Record<string, unknown>) => Row): Array<Row & KeysetRow> {
  const page: Array<Row & KeysetRow> = rows.slice(0, limit).map(read);
  const last = page.at(-1);
  if (rows.length > limit && last) last.nextKey = (rows[limit - 1]!.chave as unknown[]).map(String);
  return page;
}
