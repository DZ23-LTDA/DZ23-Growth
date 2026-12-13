import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { importFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { buildManifestEntry } from '../scripts/tabelas-fiscais/converter-ibge.js';
import { CTRIBNAC_SOURCES } from '../scripts/tabelas-fiscais/converter-ctribnac.js';
import { LC116_SOURCES } from '../scripts/tabelas-fiscais/converter-lc116.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FiscalReferenceSqlClient } from '../api/src/fiscal-reference/index.js';

/*
 * F4 (tradutor, ONB-T10) no Postgres real — migração 20261210001340_f4_ctribnac.sql:
 *   - catalog_items.ctribnac (6 dígitos ou nulo) e os CHECK de tipo/forma das tabelas de referência com `ctribnac`;
 *   - o importador carrega a tabela versionada (338 códigos, pai = item da LC 116) e é idempotente;
 *   - o down recusa com dado de uso e, sem dado, devolve o estado anterior.
 * Tudo dentro de transações DESFEITAS (o importador roda num ponto de salvamento): nenhuma linha fica visível para os
 * outros arquivos de integração que contam as tabelas de referência ao mesmo tempo.
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const dataDir = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));
const downPath = new URL('../api/src/database/migration/scripts/down/20261210001340_f4_ctribnac.sql', import.meta.url);
const downSql = existsSync(downPath) ? readFileSync(downPath, 'utf8').replace(/\r\n/gu, '\n') : '';

type PgError = { code?: string; message?: string };

describeWithDatabase('F4 (ONB-T10): cTribNac no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const temps: string[] = [];

  beforeAll(async () => {
    await admin.connect();
  });

  afterAll(async () => {
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
    await admin.end();
  });

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    throw new Error('esperava erro');
  }

  /** O importador abre e fecha a própria transação: aqui ela vira um ponto de salvamento da transação do teste. */
  const nested: FiscalReferenceSqlClient = {
    query: ((text: string, values?: unknown[]) => {
      const command = text.trim().toUpperCase();
      if (command === 'BEGIN') return admin.query('SAVEPOINT importador');
      if (command === 'COMMIT') return admin.query('RELEASE SAVEPOINT importador');
      if (command === 'ROLLBACK') return admin.query('ROLLBACK TO SAVEPOINT importador');
      return admin.query(text, values);
    }) as FiscalReferenceSqlClient['query'],
  };

  /** Roda `work` numa transação que é SEMPRE desfeita. */
  async function inRolledBack(work: () => Promise<void>): Promise<void> {
    await admin.query('BEGIN');
    try {
      await work();
    } finally {
      await admin.query('ROLLBACK');
    }
  }

  function versionedDirectory(): string {
    const dir = mkdtempSync(join(tmpdir(), 'dz23-ctribnac-int-'));
    temps.push(dir);
    const sources = { lc116: LC116_SOURCES.lc116, ctribnac: CTRIBNAC_SOURCES.ctribnac };
    const tabelas = (Object.keys(sources) as Array<keyof typeof sources>).map((tipo) => {
      const bytes = readFileSync(join(dataDir, `${tipo}.csv.gz`));
      writeFileSync(join(dir, `${tipo}.csv.gz`), bytes);
      return buildManifestEntry(tipo, bytes, sources[tipo]);
    });
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({ formato: 'dz23-tabelas-fiscais/2', data_referencia: '2026-12-10', tabelas }));
    return dir;
  }

  const columnCount = async () => (await admin.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'catalog_items' AND column_name = 'ctribnac'")).rows[0]!.n;

  it('coluna catalog_items.ctribnac (texto, anulável) e CHECK de tipo/forma com ctribnac; código de 5 dígitos recusado', async () => {
    const column = await admin.query("SELECT is_nullable, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'catalog_items' AND column_name = 'ctribnac'");
    expect(column.rows[0]).toEqual({ is_nullable: 'YES', data_type: 'text' });
    const defs = await admin.query<{ conname: string; def: string }>("SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname IN ('catalog_items_ctribnac_check', 'fiscal_reference_codes_type_check', 'fiscal_reference_codes_code_check', 'fiscal_reference_loads_type_check') ORDER BY conname");
    expect(defs.rows.map((row) => row.conname)).toEqual(['catalog_items_ctribnac_check', 'fiscal_reference_codes_code_check', 'fiscal_reference_codes_type_check', 'fiscal_reference_loads_type_check']);
    for (const row of defs.rows) expect(row.def).toMatch(/ctribnac/u);
    await inRolledBack(async () => {
      const bad = await errorOf(admin.query("INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, source, source_version) VALUES ('ctribnac', '10701', 'x', '2026-01-22', 'x', 'x')"));
      expect(bad.code).toBe('23514');
    });
  });

  it('o importador carrega a tabela versionada (338 códigos, pai = item da LC 116), registra a carga e não duplica', async () => {
    const dir = versionedDirectory();
    await inRolledBack(async () => {
      const first = await importFiscalReferenceDirectory(nested, dir);
      expect(first.tables.find((table) => table.type === 'ctribnac')).toMatchObject({ rows: 338 });
      const row = await admin.query("SELECT parent_code, valid_from::text AS valid_from FROM public.fiscal_reference_codes WHERE code_type = 'ctribnac' AND code = '010701'");
      expect(row.rows[0]).toEqual({ parent_code: '0107', valid_from: '2026-01-22' });
      expect((await admin.query("SELECT parent_code FROM public.fiscal_reference_codes WHERE code_type = 'ctribnac' AND code = '990101'")).rows[0]).toEqual({ parent_code: null });
      const second = await importFiscalReferenceDirectory(nested, dir);
      expect(second.tables.find((table) => table.type === 'ctribnac')).toMatchObject({ rows: 338, inserted: 0, updated: 0, unchanged: 338, closed: 0 });
      expect((await admin.query("SELECT count(*)::int AS n FROM public.fiscal_reference_codes WHERE code_type = 'ctribnac'")).rows[0]).toEqual({ n: 338 });
      expect((await admin.query("SELECT count(*)::int AS n FROM public.fiscal_reference_loads WHERE code_type = 'ctribnac'")).rows[0]!.n).toBeGreaterThanOrEqual(2);
    });
  });

  it('com dado de uso (tabela carregada e carga registrada), o down RECUSA antes de mudar qualquer coisa', async () => {
    expect(downSql.length).toBeGreaterThan(0);
    const dir = versionedDirectory();
    await inRolledBack(async () => {
      await importFiscalReferenceDirectory(nested, dir);
      await admin.query('SAVEPOINT descer');
      const refused = await errorOf(admin.query(downSql));
      await admin.query('ROLLBACK TO SAVEPOINT descer');
      expect(refused.message).toContain('DZ23_F4_CTRIBNAC_DOWN_HAS_ROWS');
      expect(await columnCount()).toBe(1);
    });
  });

  it('sem dado de uso, o down devolve os CHECK anteriores e tira a coluna (transação desfeita)', async () => {
    await inRolledBack(async () => {
      // Só dentro desta transação desfeita: some com o dado de uso de outras cargas para provar o caminho sem dado.
      await admin.query("DELETE FROM public.fiscal_reference_codes WHERE code_type = 'ctribnac'");
      await admin.query('UPDATE public.catalog_items SET ctribnac = NULL WHERE ctribnac IS NOT NULL');
      await admin.query('ALTER TABLE public.fiscal_reference_loads DISABLE TRIGGER trg_fiscal_reference_loads_append_only');
      await admin.query("DELETE FROM public.fiscal_reference_loads WHERE code_type = 'ctribnac'");
      await admin.query('ALTER TABLE public.fiscal_reference_loads ENABLE TRIGGER trg_fiscal_reference_loads_append_only');
      await admin.query(downSql);
      expect(await columnCount()).toBe(0);
      const def = await admin.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'fiscal_reference_codes_type_check'");
      expect(def.rows[0]!.def).not.toMatch(/ctribnac/u);
      expect(def.rows[0]!.def).toMatch(/ind_op/u);
    });
    expect(await columnCount()).toBe(1);
  });
});
