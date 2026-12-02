/**
 * F2-D2: cache dos índices na tabela GLOBAL `index_rates` (migração 20261202000900). Dado público
 * do Banco Central, igual para todas as empresas, sem inquilino.
 *
 * Quem pode o quê (o banco garante, não só o código):
 *   - dz23_app (API) só LÊ, e só numa transação com escopo de inquilino → `TenantIndexRatesReader`;
 *   - dz23_scheduler (agendador, D4) lê, insere e atualiza → `SchedulerIndexRatesStore`;
 *   - ninguém apaga (só o migrador).
 * O percentual sai do banco por `trim_scale(percent)::text`, a mesma forma canônica de
 * `normalizePercent` ("0.42", "-0.02", "0").
 */
import { sql } from 'drizzle-orm';

import type { DatabaseClient } from '../../database/connection/client.js';
import type { DatabaseService } from '../../database/index.js';
import { isIndexCode, type IndexCode, type IndexRateMonth, type IndexRateSource } from './index-rate.port.js';

export type IndexRateRecord = { index: IndexCode; month: string; percent: string; source: IndexRateSource; fetchedAt: string };

export interface IndexRatesReader {
  /** Meses gravados entre os pedidos (ordem livre); mês sem linha simplesmente não vem. */
  find(index: IndexCode, months: readonly string[]): Promise<IndexRateMonth[]>;
}

export interface IndexRatesWriter extends IndexRatesReader {
  /** Grava ou atualiza (upsert) os meses vindos do provedor. */
  save(index: IndexCode, rows: readonly IndexRateMonth[], source: IndexRateSource, fetchedAt: string): Promise<void>;
}

export function isIndexRatesWriter(store: IndexRatesReader): store is IndexRatesWriter {
  return typeof (store as Partial<IndexRatesWriter>).save === 'function';
}

type Row = { month: string; percent: string };

function mapRows(rows: unknown[]): IndexRateMonth[] {
  return (rows as Row[]).map((row) => ({ month: String(row.month), percent: String(row.percent) }));
}

/** Lista de parâmetros ($1, $2, ...) para o IN: o drizzle expande array como tupla, não como text[]. */
function monthList(months: readonly string[]) {
  return sql.join(months.map((month) => sql`${month}`), sql`, `);
}

function guard(index: IndexCode, months: readonly string[]): void {
  if (!isIndexCode(index)) throw new Error('INDEX_CODE_INVALID');
  if (months.length > 240) throw new Error('INDEX_MONTHS_TOO_MANY');
}

/** API: dz23_app dentro de `withTenantReadScope` (a política da tabela exige escopo de inquilino). */
export class TenantIndexRatesReader implements IndexRatesReader {
  constructor(private readonly database: DatabaseService, private readonly tenantId: string) {}

  async find(index: IndexCode, months: readonly string[]): Promise<IndexRateMonth[]> {
    guard(index, months);
    if (months.length === 0) return [];
    return this.database.withTenantReadScope(this.tenantId, async (transaction) => {
      const result = await transaction.execute(sql`
        SELECT month, pg_catalog.trim_scale(percent)::text AS percent
          FROM public.index_rates
         WHERE index_code = ${index} AND month IN (${monthList(months)})
      `);
      return mapRows(result.rows);
    });
  }
}

/** Agendador (D4): cliente do papel dz23_scheduler (`DatabaseService.getSchedulerClient()`). */
export class SchedulerIndexRatesStore implements IndexRatesWriter {
  constructor(private readonly client: Pick<DatabaseClient, 'execute'>) {}

  async find(index: IndexCode, months: readonly string[]): Promise<IndexRateMonth[]> {
    guard(index, months);
    if (months.length === 0) return [];
    const result = await this.client.execute(sql`
      SELECT month, pg_catalog.trim_scale(percent)::text AS percent
        FROM public.index_rates
       WHERE index_code = ${index} AND month IN (${monthList(months)})
    `);
    return mapRows(result.rows);
  }

  async save(index: IndexCode, rows: readonly IndexRateMonth[], source: IndexRateSource, fetchedAt: string): Promise<void> {
    guard(index, rows.map((row) => row.month));
    if (rows.length === 0) return;
    const values = sql.join(
      rows.map((row) => sql`(${index}, ${row.month}, ${row.percent}::numeric, ${source}, ${fetchedAt}::timestamptz)`),
      sql`, `,
    );
    // Um único comando: atômico. Valor revisado pelo provedor atualiza; igual, só a data da busca.
    await this.client.execute(sql`
      INSERT INTO public.index_rates (index_code, month, percent, source, fetched_at)
      VALUES ${values}
      ON CONFLICT (index_code, month) DO UPDATE
         SET percent = EXCLUDED.percent, source = EXCLUDED.source, fetched_at = EXCLUDED.fetched_at
    `);
  }
}

/** Memória (testes e ambiente sem banco). */
export class InMemoryIndexRatesStore implements IndexRatesWriter {
  private readonly records = new Map<string, IndexRateRecord>();

  async find(index: IndexCode, months: readonly string[]): Promise<IndexRateMonth[]> {
    guard(index, months);
    return months
      .map((month) => this.records.get(`${index}:${month}`))
      .filter((record): record is IndexRateRecord => record !== undefined)
      .map((record) => ({ month: record.month, percent: record.percent }));
  }

  async save(index: IndexCode, rows: readonly IndexRateMonth[], source: IndexRateSource, fetchedAt: string): Promise<void> {
    guard(index, rows.map((row) => row.month));
    for (const row of rows) this.records.set(`${index}:${row.month}`, { index, month: row.month, percent: row.percent, source, fetchedAt });
  }

  /** Cópia das linhas, em ordem de índice e mês (para conferência em teste). */
  rows(): IndexRateRecord[] {
    return [...this.records.values()].sort((a, b) => `${a.index}:${a.month}`.localeCompare(`${b.index}:${b.month}`));
  }
}
