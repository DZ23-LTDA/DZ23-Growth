import { sql } from 'drizzle-orm';

import { ReportEngineError } from './report-envelope.js';

import type { DatabaseService } from '../../database/database.service.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';

/*
 * F6-B2 (REQ-F6-031, REQ-F6-032; ADR-0009 §2.10): leitura segura de UMA execução de relatório.
 *
 * - UMA transação `READ ONLY` `REPEATABLE READ` (um retrato coerente para total e conferência; qualquer escrita →
 *   `25006`), numa conexão só: tudo o que a execução lê, inclusive as unidades do dono, roda nela;
 * - `SET LOCAL statement_timeout` (padrão 15 s); estourou (`57014`) → `503 REPORT_TIMEOUT` em português; a transação
 *   volta e a conexão retorna ao pool sem o tempo-limite (é `LOCAL`);
 * - o escopo de RLS da empresa (`dz23.tenant_id`, `dz23.company_id`) e as unidades visíveis (`dz23.business_unit_ids`):
 *   o dono vê todas as unidades da empresa (lidas na mesma transação); os demais, SÓ a lista recebida — lista vazia =
 *   só registros sem unidade, nunca "sem filtro";
 * - "dados até" (`dataAsOf`) = `transaction_timestamp()`, o instante do retrato.
 */

export const DEFAULT_STATEMENT_TIMEOUT_MS = 15_000;
/** Teto do tempo-limite de uma execução (5 min): nem o worker de exportação passa disso. */
export const MAX_STATEMENT_TIMEOUT_MS = 300_000;

/** A transação da execução (só leitura). É a única conexão que o relatório usa. */
export type ReadOnlyTx = DatabaseTransaction;

export interface ReportReadInput {
  tenantId: string;
  companyId: string;
  /** `'all'` só para o dono; para os demais a lista (vazia = só registros sem unidade). */
  businessUnitIds: 'all' | readonly string[];
  statementTimeoutMs: number;
}

export interface ReportReadSnapshot {
  tx: ReadOnlyTx;
  /** Instante do retrato (início da transação). */
  dataAsOf: Date;
}

export interface ReportReadExecutor {
  run<T>(input: ReportReadInput, work: (snapshot: ReportReadSnapshot) => Promise<T>): Promise<T>;
}

/** Tempo-limite inteiro entre 1 ms e 5 min (erro de programação fora disso). */
export function checkedStatementTimeout(value: number | undefined): number {
  const ms = value ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_STATEMENT_TIMEOUT_MS) {
    throw new ReportEngineError('REPORT_ENGINE_CONTRACT', { reason: 'tempo_limite_invalido' });
  }
  return ms;
}

/** O SQLSTATE do erro (o do Postgres vem no próprio erro ou na causa, conforme a camada que embrulhou). */
export function sqlStateOf(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === 'object' && current !== null; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export const isStatementTimeout = (error: unknown): boolean => sqlStateOf(error) === '57014';

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** Lista limpa de unidades (minúsculas, sem repetição, em ordem; o que não é UUID sai — falha fechada). */
export function normalizedUnitIds(ids: readonly unknown[]): string[] {
  return [...new Set(ids.filter((id): id is string => typeof id === 'string').map((id) => id.trim().toLowerCase()).filter((id) => UUID_TEXT.test(id)))].sort();
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

/** Postgres: a transação de leitura de uma execução, como descrito no topo do arquivo. */
export function postgresReportReadExecutor(database: Pick<DatabaseService, 'getClient'>): ReportReadExecutor {
  return {
    async run<T>(input: ReportReadInput, work: (snapshot: ReportReadSnapshot) => Promise<T>): Promise<T> {
      const statementTimeoutMs = checkedStatementTimeout(input.statementTimeoutMs);
      const tenantId = input.tenantId.trim();
      const companyId = input.companyId.trim();
      if (!tenantId || !companyId) throw new ReportEngineError('REPORT_ENGINE_CONTRACT', { reason: 'escopo_sem_empresa' });
      const memberUnits = input.businessUnitIds === 'all' ? null : normalizedUnitIds(input.businessUnitIds);
      try {
        return await database.getClient().transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('statement_timeout', ${String(statementTimeoutMs)}, true), set_config('jit', 'off', true),
            set_config('dz23.tenant_id', ${tenantId}, true), set_config('dz23.company_id', ${companyId}, true)`);
          const units = memberUnits ?? normalizedUnitIds(rowsOf(await tx.execute(sql`SELECT u.id::text AS id FROM public.business_units AS u
            WHERE u.tenant_id = ${tenantId} AND u.company_id::text = ${companyId} ORDER BY u.id`)).map((row) => row.id));
          const snapshot = rowsOf(await tx.execute(sql`SELECT set_config('dz23.business_unit_ids', ${units.join(',')}, true) AS units,
            (extract(epoch FROM transaction_timestamp()) * 1000)::bigint::text AS as_of_ms`))[0];
          const dataAsOf = new Date(Number(snapshot?.as_of_ms));
          if (Number.isNaN(dataAsOf.getTime())) throw new ReportEngineError('REPORT_ENGINE_CONTRACT', { reason: 'retrato_sem_instante' });
          return work({ tx, dataAsOf });
        }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
      } catch (error) {
        if (isStatementTimeout(error)) throw new ReportEngineError('REPORT_TIMEOUT', { statementTimeoutMs });
        throw error;
      }
    },
  };
}
