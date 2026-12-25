import { sql } from 'drizzle-orm';

import { IMPORT_TARGETS } from './import.types.js';

import type { DatabaseService } from '../database/index.js';
import type { ImportScope, ImportTarget } from './import.types.js';

/*
 * FECHO-W7: depois de uma importação grande o Postgres ainda planeja as consultas com a contagem antiga das tabelas, e o
 * relatório que levava milissegundos passa de 15 s até a manutenção automática rodar (cerca de 1 minuto; em tabela já grande,
 * só quando 10% dela muda).
 *
 * O papel da API (`dz23_app`) NÃO pode rodar ANALYZE: o Postgres só deixa o dono da tabela, e dar esse direito à API seria
 * privilégio novo. Então a divisão é:
 *   - a API, ao fim da gravação, só AVISA pelo canal do banco (`NOTIFY`, que não pede privilégio), com o nome do destino e
 *     nenhum dado de empresa ou de cliente;
 *   - a rotina `estatisticas-importacao` (backend/scripts), com o papel dono que já existe (`dz23_migrator`), ouve o canal e
 *     atualiza só as tabelas da lista fixa abaixo.
 */
export const IMPORT_STATISTICS_CHANNEL = 'dz23_import_statistics';

const BATCH = ['data_import_batches', 'data_import_rows'] as const;
const PARTIES = ['parties', 'party_addresses', 'party_contacts', ...BATCH] as const;
const CATALOG = ['catalog_items', 'catalog_categories', ...BATCH] as const;

export const IMPORT_STATISTICS_TABLES: Readonly<Record<ImportTarget, readonly string[]>> = {
  clientes: PARTIES,
  fornecedores: PARTIES,
  produtos: CATALOG,
  servicos: CATALOG,
  'finance-titles': ['fin_documents', 'fin_installments', 'fin_allocations', 'fin_ledger_entries', 'fin_settlements', 'accounting_events', ...BATCH],
  'bank-opening-balances': ['fin_bank_accounts', ...BATCH],
};

export async function announceImportCommit(database: DatabaseService, scope: ImportScope, target: ImportTarget): Promise<void> {
  await database.withTenantScope(scope, (tx) => tx.execute(sql`SELECT pg_catalog.pg_notify(${IMPORT_STATISTICS_CHANNEL}, ${target})`));
}

/** O que a rotina usa do cliente do Postgres (`pg`). */
export interface StatisticsClient {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

export class ImportStatisticsRoleError extends Error {
  readonly code = 'IMPORT_STATISTICS_ROLE';
  constructor(role: string) {
    super(`A estatística é atualizada pelo papel dz23_migrator, dono das tabelas (conectado como ${role}).`);
  }
}

/** Sem o papel dono o Postgres só emite um aviso e PULA a tabela: aqui isso vira erro, para não parecer que atualizou. */
export async function assertStatisticsRole(client: StatisticsClient): Promise<void> {
  const row = (await client.query('SELECT current_user::text AS role')).rows[0] as { role: string } | undefined;
  if (row?.role !== 'dz23_migrator') throw new ImportStatisticsRoleError(row?.role ?? 'desconhecido');
}

const KNOWN_TABLES: readonly string[] = [...new Set(Object.values(IMPORT_STATISTICS_TABLES).flat())];

/** ANALYZE não trava leitura nem gravação. Só tabela da lista fixa vira texto de comando. */
export async function analyzeImportTables(client: StatisticsClient, tables: readonly string[]): Promise<void> {
  await assertStatisticsRole(client);
  for (const table of KNOWN_TABLES.filter((known) => tables.includes(known))) await client.query(`ANALYZE public.${table}`);
}

/** Tabelas de importação com pelo menos `minimumChanges` linhas mexidas desde a última estatística. */
export async function staleImportTables(client: StatisticsClient, minimumChanges: number): Promise<string[]> {
  const result = await client.query(
    `SELECT relname::text AS name FROM pg_catalog.pg_stat_user_tables
      WHERE schemaname = 'public' AND relname = ANY($1::text[]) AND n_mod_since_analyze >= $2 ORDER BY relname`,
    [KNOWN_TABLES, minimumChanges],
  );
  return result.rows.map((row) => (row as { name: string }).name);
}

/** Junta os avisos que chegam enquanto uma rodada está em andamento: várias importações seguidas viram uma rodada só. */
export function createStatisticsQueue(refresh: (tables: readonly string[]) => Promise<void>, onError: (error: unknown) => void = () => undefined) {
  const pending = new Set<string>();
  let running: Promise<void> | undefined;

  async function drain(): Promise<void> {
    while (pending.size > 0) {
      const tables = [...pending];
      pending.clear();
      try {
        await refresh(tables);
      } catch (error) {
        onError(error);
      }
    }
    running = undefined;
  }

  return {
    push(target: string | undefined): void {
      if (!IMPORT_TARGETS.some((known) => known === target)) return;
      for (const table of IMPORT_STATISTICS_TABLES[target as ImportTarget]) pending.add(table);
      running ??= drain();
    },
    idle: async (): Promise<void> => { await running; },
  };
}
