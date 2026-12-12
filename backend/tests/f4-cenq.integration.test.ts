import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { importFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { buildManifestEntry } from '../scripts/tabelas-fiscais/converter-ibge.js';
import { CENQ_SOURCES } from '../scripts/tabelas-fiscais/converter-cenq.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FiscalReferenceSqlClient } from '../api/src/fiscal-reference/index.js';

/*
 * F4 (tradutor, ONB-T13) no Postgres real — migração 20261210001382_f4_ipi_cenq.sql:
 *   - CHECK de tipo/forma das tabelas de referência com `cenq` (3 dígitos);
 *   - o importador carrega a tabela versionada (132 códigos, grupo no attributes) e é idempotente;
 *   - a função do CHECK da regra de operação aceita o IPI com ou sem cEnq (nulo ou 3 dígitos) e recusa outra forma;
 *   - o down recusa com dado de uso e, sem dado, devolve o estado anterior.
 * Tudo em transações DESFEITAS (o importador roda num ponto de salvamento): nada fica visível para as outras integrações.
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const dataDir = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));
const downPath = new URL('../api/src/database/migration/scripts/down/20261210001382_f4_ipi_cenq.sql', import.meta.url);
const downSql = existsSync(downPath) ? readFileSync(downPath, 'utf8').replace(/\r\n/gu, '\n') : '';

type PgError = { code?: string; message?: string };

const TAXES = (ipi: Record<string, unknown>) => JSON.stringify({
  icms: { cst: null, csosn: null, ratePpm: null, baseReductionPpm: 0, cBenef: null }, ipi, pisCofins: { cst: null },
  iss: { lc116: null, ratePpm: null, retained: null, municipalTaxCode: null }, ibsCbs: { cstIbsCbs: null, cclasstrib: null },
});

describeWithDatabase('F4 (ONB-T13): cEnq do IPI no PostgreSQL', () => {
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

  const nested: FiscalReferenceSqlClient = {
    query: ((text: string, values?: unknown[]) => {
      const command = text.trim().toUpperCase();
      if (command === 'BEGIN') return admin.query('SAVEPOINT importador');
      if (command === 'COMMIT') return admin.query('RELEASE SAVEPOINT importador');
      if (command === 'ROLLBACK') return admin.query('ROLLBACK TO SAVEPOINT importador');
      return admin.query(text, values);
    }) as FiscalReferenceSqlClient['query'],
  };

  async function inRolledBack(work: () => Promise<void>): Promise<void> {
    await admin.query('BEGIN');
    try {
      await work();
    } finally {
      await admin.query('ROLLBACK');
    }
  }

  function versionedDirectory(): string {
    const dir = mkdtempSync(join(tmpdir(), 'dz23-cenq-int-'));
    temps.push(dir);
    const bytes = readFileSync(join(dataDir, 'cenq.csv.gz'));
    writeFileSync(join(dir, 'cenq.csv.gz'), bytes);
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({ formato: 'dz23-tabelas-fiscais/2', data_referencia: '2026-12-11',
      tabelas: [buildManifestEntry('cenq', bytes, CENQ_SOURCES.cenq)] }));
    return dir;
  }

  const valid = async (ipi: Record<string, unknown>) =>
    (await admin.query<{ ok: boolean }>('SELECT dz23_private.f4_operation_rule_taxes_is_valid($1::jsonb) AS ok', [TAXES(ipi)])).rows[0]!.ok;

  it('CHECK de tipo/forma com cenq; código de 2 dígitos recusado', async () => {
    const defs = await admin.query<{ conname: string; def: string }>("SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname IN ('fiscal_reference_codes_type_check', 'fiscal_reference_codes_code_check', 'fiscal_reference_loads_type_check') ORDER BY conname");
    expect(defs.rows).toHaveLength(3);
    for (const row of defs.rows) expect(row.def).toMatch(/cenq/u);
    await inRolledBack(async () => {
      const bad = await errorOf(admin.query("INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, source, source_version) VALUES ('cenq', '99', 'x', '2020-11-01', 'x', 'x')"));
      expect(bad.code).toBe('23514');
    });
  });

  it('o importador carrega a tabela versionada (132 códigos, grupo no attributes) e não duplica', async () => {
    const dir = versionedDirectory();
    await inRolledBack(async () => {
      const first = await importFiscalReferenceDirectory(nested, dir);
      expect(first.tables.find((table) => table.type === 'cenq')).toMatchObject({ rows: 132 });
      const row = await admin.query("SELECT description, attributes, valid_from::text AS valid_from FROM public.fiscal_reference_codes WHERE code_type = 'cenq' AND code = '999'");
      expect(row.rows[0]).toEqual({ description: 'Tributação normal IPI; Outros;', attributes: { grupo: 'Outros' }, valid_from: '2020-11-01' });
      const second = await importFiscalReferenceDirectory(nested, dir);
      expect(second.tables.find((table) => table.type === 'cenq')).toMatchObject({ rows: 132, inserted: 0, updated: 0, unchanged: 132, closed: 0 });
    });
  });

  it('a função do CHECK da regra de operação aceita o IPI sem cEnq (versão antiga), com cEnq nulo ou de 3 dígitos; recusa outra forma ou chave a mais', async () => {
    expect(await valid({ cst: '50', useTipi: true })).toBe(true);
    expect(await valid({ cst: '50', useTipi: true, cEnq: '999' })).toBe(true);
    expect(await valid({ cst: '50', useTipi: true, cEnq: null })).toBe(true);
    expect(await valid({ cst: '50', useTipi: true, cEnq: '99' })).toBe(false);
    expect(await valid({ cst: '50', useTipi: true, cEnq: 999 })).toBe(false);
    expect(await valid({ cst: '50', useTipi: true, cEnq: '999', outra: 1 })).toBe(false);
    expect(await valid({ cst: '50' })).toBe(false);
  });

  it('com a tabela carregada, o down RECUSA antes de mudar qualquer coisa', async () => {
    expect(downSql.length).toBeGreaterThan(0);
    const dir = versionedDirectory();
    await inRolledBack(async () => {
      await importFiscalReferenceDirectory(nested, dir);
      await admin.query('SAVEPOINT descer');
      const refused = await errorOf(admin.query(downSql));
      await admin.query('ROLLBACK TO SAVEPOINT descer');
      expect(refused.message).toContain('DZ23_F4_IPI_CENQ_DOWN_HAS_ROWS');
      expect(await valid({ cst: '50', useTipi: true, cEnq: '999' })).toBe(true);
    });
  });
});
