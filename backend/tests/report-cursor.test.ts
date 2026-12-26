import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { buildReportResult, keysetAfter, keysetOrderBy, metricLookupOf, nextCursorOf, reportFiltersSchema, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { AnyLibraryReport, KeysetKey, ReportBaseFilters, ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { KeysetKind } from '../api/src/reports/types.js';

/*
 * F6-FECHO-REQ (REQ-F6-031): o cursor por chave das listas de detalhe, sem banco. A ordem e a posição no SQL de cada lista são
 * provadas no Postgres em `f6-listas-operacionais.integration.test.ts`. Dados SINTETICOS.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const OWNER: EffectiveAccess = { profileId: 'p', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const scopeOf = (companyId = 'empresa-a', tenantId = 't-SINTETICO') => reportScopeOf({ tenantId, companyId, actorId: 'u-1', access: OWNER, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW });
let transactions = 0;
const executor: ReportReadExecutor = { run: async (_input, work) => { transactions += 1; return work({ tx: {} as DatabaseTransaction, dataAsOf: NOW }); } };
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROWS = Array.from({ length: 7 }, (_, index) => id(index + 1));
const seen: ReportBaseFilters[] = [];

function listReport(key = 'lista_sintetica', keyset: readonly KeysetKind[] | null = ['uuid']): AnyLibraryReport {
  return {
    key, title: 'Lista SINTETICO', module: 'crm', access: () => ({ allowed: true }), filters: reportFiltersSchema({}), ...(keyset ? { keyset } : {}),
    async run(ctx, filters) {
      seen.push(filters);
      const after = filters.cursor?.[0];
      const start = after === undefined ? (filters.page - 1) * filters.pageSize : ROWS.indexOf(after) + 1;
      const rows = ROWS.slice(start, start + filters.pageSize);
      const more = start + filters.pageSize < ROWS.length;
      return buildReportResult(ctx, {
        reportKey: key, title: 'Lista SINTETICO', period: filters.period, columns: [], rows: rows.map((row) => ({ id: row })), totals: {}, reconciliation: [], metrics: [],
        page: { page: filters.page, pageSize: filters.pageSize, total: ROWS.length, ...(keyset ? { nextCursor: nextCursorOf(ctx, key, keyset, filters, more ? [rows.at(-1)!] : undefined) } : {}) },
      }, metricLookupOf([]));
    },
  } as AnyLibraryReport;
}
const PERIOD = { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21', pageSize: '3' };
const run = (query: Record<string, unknown> = {}, report = listReport(), scope = scopeOf()) => runReport(report, scope, { ...PERIOD, ...query }, { executor, now: () => NOW });
const idsOf = (result: { rows: unknown[] }) => (result.rows as Array<{ id: string }>).map((row) => row.id);
const firstCursor = async () => (await run()).page!.nextCursor!;

describe('F6-FECHO-REQ: cursor por chave no motor', () => {
  it('anda a lista inteira pelo cursor, sem repetir nem pular, e termina com nextCursor nulo', async () => {
    const walked: string[] = [];
    let cursor: string | null | undefined;
    do {
      const result = await run(cursor ? { cursor } : {});
      walked.push(...idsOf(result));
      cursor = result.page!.nextCursor;
    } while (cursor);
    expect(cursor).toBeNull();
    expect(walked).toEqual(ROWS);
  });

  it('page continua valendo sozinha; com cursor ela é só o número mostrado', async () => {
    expect(idsOf(await run({ page: '2' }))).toEqual(ROWS.slice(3, 6));
    const byCursor = await run({ page: '2', cursor: await firstCursor() });
    expect(idsOf(byCursor)).toEqual(ROWS.slice(3, 6));
    expect(byCursor.page).toMatchObject({ page: 2, pageSize: 3, total: 7 });
  });

  it('cursor de outra empresa, inquilino, relatório ou período → 400 em português, antes de abrir a transação', async () => {
    const cursor = await firstCursor();
    const before = transactions;
    for (const attempt of [
      () => run({ cursor }, listReport(), scopeOf('empresa-b')), () => run({ cursor }, listReport(), scopeOf('empresa-a', 't-outro')),
      () => run({ cursor }, listReport('outra_lista')), () => run({ cursor, from: '2026-12-02' }), () => run({ cursor, granularity: 'mes' }),
      () => run({ cursor }, listReport('lista_sintetica', null)), () => run({ cursor }, listReport('lista_sintetica', ['instante', 'uuid'])),
    ]) await expect(attempt()).rejects.toMatchObject({ code: 'REPORT_CURSOR_INVALID', statusCode: 400, message: expect.stringMatching(/primeira página/u) });
    expect(transactions).toBe(before);
    // Tamanho da página e comparação não mudam a lista: o cursor segue valendo.
    expect(idsOf(await run({ cursor, pageSize: '2', comparison: 'periodo_anterior' }))).toEqual(ROWS.slice(3, 5));
  });

  it('cursor quebrado de qualquer jeito → 400, nunca 500', async () => {
    const good = JSON.parse(Buffer.from(await firstCursor(), 'base64url').toString('utf8')) as Record<string, unknown>;
    const forged = (change: Record<string, unknown>) => Buffer.from(JSON.stringify({ ...good, ...change }), 'utf8').toString('base64url');
    const broken: unknown[] = ['', ' ', 'abc', '%%%', '../../etc', 'x'.repeat(10_000), ['a', 'b'], 7, { a: 1 }, Buffer.from('null').toString('base64url'), Buffer.from('[]').toString('base64url'),
      forged({ v: 2 }), forged({ k: [] }), forged({ k: 'x' }), forged({ k: [5] }), forged({ k: [null] }), forged({ k: ['nao-e-uuid'] }), forged({ k: [id(1), id(2)] }), forged({ k: [`${id(1)}'; DROP TABLE x`] })];
    for (const cursor of broken) await expect(run({ cursor }), JSON.stringify(cursor)).rejects.toMatchObject({ statusCode: 400, code: 'REPORT_CURSOR_INVALID' });
  });

  it('valor de cada tipo é conferido: dia que não existe, número fora da faixa e caractere nulo não chegam ao banco', async () => {
    const ctx = { tenantId: 't-SINTETICO', companyId: 'empresa-a' };
    const filters = { period: { from: '2026-12-01', to: '2026-12-21' }, comparison: 'nenhuma', granularity: 'dia', page: 1, pageSize: 3 } as const;
    const accepts = (kind: KeysetKind, value: string) => nextCursorOf(ctx, 'lista_sintetica', [kind], filters, [value]) !== undefined;
    for (const [kind, good, bad] of [
      ['data', ['2026-02-28', '2024-02-29'], ['2026-02-30', '2026-13-01', 'infinity', '']],
      ['instante', ['2026-12-21T10:00:00.123456Z'], ['2026-12-21', '2026-02-30T10:00:00.000000Z', '2026-12-21T25:00:00.000000Z', '-infinity']],
      ['inteiro', ['0', '-5', '2147483647'], ['2147483648', '1.5', '', '1e3']],
      ['booleano', ['true', 'false'], ['t', '1', '']],
      ['texto', ['', 'pão "de" queijo', 'x'.repeat(1_000)], ['a\u0000b', 'x'.repeat(5_000)]],
      ['uuid', [id(1)], ['1', '']],
    ] as Array<[KeysetKind, string[], string[]]>) {
      for (const value of good) expect(accepts(kind, value), `${kind} ${value.slice(0, 30)}`).toBe(true);
      for (const value of bad) expect(accepts(kind, value), `${kind} ${value.slice(0, 30)}`).toBe(false);
    }
  });

  it('a comparação de períodos roda sem o cursor: ele é uma posição na lista do período atual', async () => {
    const cursor = await firstCursor();
    seen.length = 0;
    await run({ cursor, comparison: 'periodo_anterior' });
    expect(seen.map((filters) => filters.cursor)).toEqual([[ROWS[2]], undefined]);
  });

  it('SQL: a condição segue a direção de cada chave, com o id no fim, e a ordem é a mesma', () => {
    const keys: KeysetKey[] = [{ expression: sql`t.padrao`, direction: 'desc', kind: 'booleano' }, { expression: sql`t.nome`, direction: 'asc', kind: 'texto' }, { expression: sql`t.id`, direction: 'asc', kind: 'uuid' }];
    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(keysetOrderBy(keys)).sql).toBe('t.padrao DESC, t.nome ASC, t.id ASC');
    const after = dialect.sqlToQuery(keysetAfter(keys, ['true', 'Pão', id(1)]));
    expect(after.sql.replace(/\s+/gu, ' ')).toBe('(t.padrao < $1::boolean OR (t.padrao = $2::boolean AND (t.nome > $3::text OR (t.nome = $4::text AND t.id > $5::uuid))))');
    expect(after.params).toEqual(['true', 'true', 'Pão', 'Pão', id(1)]);
    expect(dialect.sqlToQuery(keysetAfter(keys, undefined)).sql).toBe('TRUE');
  });
});
