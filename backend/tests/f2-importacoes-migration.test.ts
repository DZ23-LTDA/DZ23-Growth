import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { IMPORT_BATCH_STATUSES, IMPORT_DUPLICATE_MODES, IMPORT_ROW_STATUSES, IMPORT_SOURCES, IMPORT_TARGETS } from '../api/src/imports/import.types.js';

/*
 * F2-E1: migração 20261202001400_f2_importacoes.sql (lotes e linhas da importação por planilha).
 * Teste estático; o efeito no banco real (empresa B não lê nem grava lote da A como dz23_app,
 * privilégio mínimo, linha única por lote) fica em imports.integration.test.ts, banco dz23_f2_e1.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202001400_f2_importacoes.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

const TABLES = ['data_import_batches', 'data_import_rows'] as const;
const SCOPE = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

function table(nameOf: string): string {
  return block(sql, `CREATE TABLE public.${nameOf} (`, '\n);');
}

function listIn(source: string, constraint: string, column: string): string[] {
  const match = source.match(new RegExp(`CONSTRAINT ${constraint} CHECK \\(${column} IN \\(([^)]*)\\)\\)`, 'u'));
  expect(match, constraint).not.toBeNull();
  return match![1]!.split(',').map((value) => value.trim().replace(/'/gu, ''));
}

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_IMPORTACOES_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|DELETE FROM|ALTER TABLE public\.(parties|catalog_items)/u);
  });

  it('colunas padrão em toda tabela', () => {
    for (const nameOf of TABLES) {
      const body = table(nameOf);
      expect(body, nameOf).toMatch(/\n\s+id uuid DEFAULT pg_catalog\.gen_random_uuid\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+tenant_id text NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+company_id text NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+created_at timestamp with time zone DEFAULT pg_catalog\.now\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+updated_at timestamp with time zone DEFAULT pg_catalog\.now\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+created_by text NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+updated_by text,/u);
      expect(body, nameOf).toMatch(/\n\s+deleted_at timestamp with time zone,/u);
      expect(body, nameOf).toContain(`CONSTRAINT ${nameOf}_pkey PRIMARY KEY (id)`);
      expect(body, nameOf).toContain(`CONSTRAINT ${nameOf}_scope_check CHECK`);
      expect(body, nameOf).not.toMatch(/\b(real|double precision|float\d?|money)\b/u);
    }
  });

  it('domínios iguais aos do TypeScript (destino, fonte, estado do lote e da linha, modo de duplicado)', () => {
    const batches = table('data_import_batches');
    // F3-C7: a 001060 amplia a regra com os destinos do financeiro (f3-importacao-financeira-migration.test.ts
    // confere a lista inteira); a 001400 continua com os 4 da F2, que são o começo da lista do código.
    expect(listIn(batches, 'data_import_batches_target_check', 'target')).toEqual(IMPORT_TARGETS.slice(0, 4));
    expect(listIn(batches, 'data_import_batches_source_check', 'source')).toEqual([...IMPORT_SOURCES]);
    expect(listIn(batches, 'data_import_batches_status_check', 'status')).toEqual([...IMPORT_BATCH_STATUSES]);
    expect(batches).toContain(`CONSTRAINT data_import_batches_duplicate_mode_check CHECK (((duplicate_mode IS NULL) OR (duplicate_mode = ANY (ARRAY[${IMPORT_DUPLICATE_MODES.map((mode) => `'${mode}'::text`).join(', ')}]))))`);
    expect(listIn(table('data_import_rows'), 'data_import_rows_status_check', 'status')).toEqual([...IMPORT_ROW_STATUSES]);
  });

  it('limites no banco: contagens até 20 000, hash SHA-256, nome do arquivo, chave e JSON em lista', () => {
    const batches = table('data_import_batches');
    expect(batches).toContain('CONSTRAINT data_import_batches_counts_check CHECK');
    expect(batches).toContain('(total <= 20000)');
    expect(batches).toContain("CONSTRAINT data_import_batches_sha256_check CHECK ((file_sha256 ~ '^[0-9a-f]{64}$'::text))");
    expect(batches).toContain('CONSTRAINT data_import_batches_file_name_check CHECK');
    expect(batches).toContain('CONSTRAINT data_import_batches_commit_key_check CHECK');
    expect(batches).toContain("CONSTRAINT data_import_batches_column_map_check CHECK ((pg_catalog.jsonb_typeof(column_map) = 'array'::text))");
    const rows = table('data_import_rows');
    expect(rows).toContain("CONSTRAINT data_import_rows_json_check CHECK (((pg_catalog.jsonb_typeof(errors) = 'array'::text) AND (pg_catalog.jsonb_typeof(raw) = 'array'::text)))");
    expect(rows).toContain('CONSTRAINT data_import_rows_row_number_check CHECK (((row_number >= 1) AND (row_number <= 1048576)))');
  });

  it('uma linha por número no lote; linha nunca de lote de outra empresa (FK composta)', () => {
    expect(table('data_import_batches')).toContain('CONSTRAINT data_import_batches_scope_id_key UNIQUE (tenant_id, company_id, id)');
    const rows = table('data_import_rows');
    expect(rows).toContain('CONSTRAINT data_import_rows_batch_row_key UNIQUE (tenant_id, company_id, batch_id, row_number)');
    expect(rows).toContain('CONSTRAINT data_import_rows_batch_fkey FOREIGN KEY (tenant_id, company_id, batch_id) REFERENCES public.data_import_batches(tenant_id, company_id, id)');
  });

  it('índices por (tenant_id, company_id, ...): histórico de lotes e linhas por estado', () => {
    expect(sql).toContain('CREATE INDEX idx_data_import_batches_scope_created ON public.data_import_batches USING btree (tenant_id, company_id, created_at DESC);');
    expect(sql).toContain('CREATE INDEX idx_data_import_rows_batch_status ON public.data_import_rows USING btree (tenant_id, company_id, batch_id, status, row_number);');
  });

  it('RLS ligado e forçado; políticas _app_select/insert/update pela empresa da transação e _migrator; app nunca apaga', () => {
    for (const nameOf of TABLES) {
      expect(sql).toContain(`ALTER TABLE public.${nameOf} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${nameOf} FORCE ROW LEVEL SECURITY;`);
      const select = block(sql, `CREATE POLICY ${nameOf}_app_select ON public.${nameOf}`, ';');
      expect(select).toContain('FOR SELECT TO dz23_app');
      expect(select).toContain(`USING (${SCOPE})`);
      const insert = block(sql, `CREATE POLICY ${nameOf}_app_insert ON public.${nameOf}`, ';');
      expect(insert).toContain(`WITH CHECK (${SCOPE})`);
      const update = block(sql, `CREATE POLICY ${nameOf}_app_update ON public.${nameOf}`, ';');
      expect(update).toContain(`USING (${SCOPE})`);
      expect(update).toContain(`WITH CHECK (${SCOPE})`);
      expect(sql).toContain(`CREATE POLICY ${nameOf}_migrator ON public.${nameOf} TO dz23_migrator`);
      expect(sql).not.toContain(`${nameOf}_app_delete`);
    }
    expect(sql.match(/CREATE POLICY /gu)).toHaveLength(8);
  });

  it('privilégio mínimo: REVOKE geral; app lê e insere; UPDATE só das colunas de estado (o bruto da linha não muda)', () => {
    for (const nameOf of TABLES) {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM PUBLIC;`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(sql).toContain(`GRANT SELECT, INSERT ON TABLE public.${nameOf} TO dz23_app;`);
    }
    expect(sql).toContain('GRANT UPDATE (status, total, valid, invalid, duplicates, created_count, updated_count, column_map, duplicate_mode, commit_key, commit_result, undo_result, updated_at, updated_by) ON TABLE public.data_import_batches TO dz23_app;');
    expect(sql).toContain('GRANT UPDATE (status, errors, normalized, record_id, updated_at, updated_by) ON TABLE public.data_import_rows TO dz23_app;');
    expect(sql.match(/^GRANT UPDATE /gmu)).toHaveLength(2);
    expect(sql).not.toMatch(/GRANT [^;]*(DELETE|TRUNCATE)[^;]*TO dz23_app/u);
  });

  it('conferência final falha fechada (RLS, políticas e privilégio)', () => {
    const check = block(sql, 'DO $f2_importacoes_check$', '$f2_importacoes_check$;');
    expect(check).toContain('DZ23_F2_IMPORTACOES_RLS_MISSING');
    expect(check).toContain('DZ23_F2_IMPORTACOES_POLICY_MISSING');
    expect(check).toContain('DZ23_F2_IMPORTACOES_PRIVILEGE');
    expect(check).toContain('DZ23_F2_IMPORTACOES_APP_ACCESS_MISSING');
  });

  it('down: só desfaz sem lote gravado, das linhas para o lote, como migrador', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_DATA_IMPORTS_NOT_EMPTY'");
    const order = ['DROP TABLE public.data_import_rows;', 'DROP TABLE public.data_import_batches;'].map((statement) => down.indexOf(statement));
    expect(order.every((position) => position > -1)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });
});
