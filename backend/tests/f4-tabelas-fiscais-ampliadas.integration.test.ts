import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresFiscalReferenceRepository, importFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { validEnv } from './helpers/env.js';
import { BASE_COLUMNS, sampleF4Tables, writeFiscalDirectory } from './helpers/fiscal-reference-fixture.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F4-B1 no Postgres real (migração 20261210000250_f4_tabelas_fiscais_ampliadas.sql), banco descartável
 * dz23_f4_b1:
 *   - colunas attributes/parent_code, CHECK de tipo/forma/tamanho e índice existem;
 *   - dz23_app só LÊ fiscal_reference_codes e fiscal_reference_loads (e só com escopo de inquilino);
 *   - o importador /2 grava attributes e parent_code, é idempotente e registra cada carga;
 *   - fiscal_reference_loads é só-inserção, até para o migrador;
 *   - findValid/search por data leem a vigência do dia e trazem atributos e pai;
 *   - o down (em transação desfeita) devolve o estado da F2.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const legacyFixtures = fileURLToPath(new URL('./fixtures/tabelas-fiscais/', import.meta.url));
const downPath = new URL('../api/src/database/migration/scripts/down/20261210000250_f4_tabelas_fiscais_ampliadas.sql', import.meta.url);
const downSql = existsSync(downPath) ? readFileSync(downPath, 'utf8').replace(/\r\n/gu, '\n') : '';

type PgError = { code?: string; message?: string };

describeWithDatabase('F4-B1: tabelas fiscais ampliadas no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const temps: string[] = [];
  const tag = randomUUID();
  let database: DatabaseService;
  let repository: PostgresFiscalReferenceRepository;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '5',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    repository = new PostgresFiscalReferenceRepository(database);
    await admin.query('DELETE FROM public.fiscal_reference_codes');
  });

  afterAll(async () => {
    await admin.query('DELETE FROM public.fiscal_reference_codes').catch(() => undefined);
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function asApp<T>(work: () => Promise<T>, tenantId: string | null = 'tenant-f4b1'): Promise<T> {
    await app.query('BEGIN');
    try {
      if (tenantId !== null) await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', 'empresa-a', true)", [tenantId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'dz23-f4b1-int-'));
    temps.push(dir);
    return dir;
  }

  const count = async (table: string, where = 'true'): Promise<number> => Number((await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.${table} WHERE ${where}`)).rows[0]!.n);
  const insertCode = (type: string, code: string, extra = '', values = '') => admin.query(
    `INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, source, source_version${extra}) VALUES ($1, $2, 'SINTETICO', '2026-01-01', 'SINTETICO', 'SINTETICO'${values})`,
    [type, code],
  );

  it('a migração põe attributes (objeto, padrão {}), parent_code, os CHECK novos e o índice (tipo, pai)', async () => {
    const columns = await admin.query<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
      "SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'fiscal_reference_codes' AND column_name IN ('attributes', 'parent_code') ORDER BY column_name",
    );
    expect(columns.rows).toEqual([
      { column_name: 'attributes', data_type: 'jsonb', is_nullable: 'NO', column_default: "'{}'::jsonb" },
      { column_name: 'parent_code', data_type: 'text', is_nullable: 'YES', column_default: null },
    ]);
    const checks = await admin.query<{ conname: string }>(
      "SELECT conname FROM pg_constraint WHERE conrelid = 'public.fiscal_reference_codes'::regclass AND contype = 'c' ORDER BY conname",
    );
    expect(checks.rows.map((row) => row.conname)).toEqual(expect.arrayContaining([
      'fiscal_reference_codes_attributes_check', 'fiscal_reference_codes_code_check', 'fiscal_reference_codes_parent_code_check', 'fiscal_reference_codes_type_check',
    ]));
    const index = await admin.query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_fiscal_reference_codes_type_parent'");
    expect(index.rows[0]?.indexdef).toMatch(/\(code_type, parent_code\)/u);
  });

  it('dz23_app não grava em fiscal_reference_codes nem em fiscal_reference_loads, mesmo com escopo', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const privileges = await admin.query(`
      SELECT has_table_privilege('dz23_app', 'public.fiscal_reference_loads', 'SELECT') AS loads_select,
             has_table_privilege('dz23_app', 'public.fiscal_reference_loads', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS loads_write,
             has_table_privilege('dz23_app', 'public.fiscal_reference_codes', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS codes_write,
             has_table_privilege('dz23_scheduler', 'public.fiscal_reference_loads', 'SELECT,INSERT,UPDATE,DELETE') AS scheduler_any,
             has_table_privilege('dz23_omnichannel_worker', 'public.fiscal_reference_loads', 'SELECT,INSERT,UPDATE,DELETE') AS worker_any,
             has_table_privilege('public', 'public.fiscal_reference_loads', 'SELECT,INSERT,UPDATE,DELETE') AS public_any,
             (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.fiscal_reference_loads'::regclass) AS rls_forced
    `);
    expect(privileges.rows[0]).toEqual({ loads_select: true, loads_write: false, codes_write: false, scheduler_any: false, worker_any: false, public_any: false, rls_forced: true });
    const statements = [
      "INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, source, source_version, attributes) VALUES ('cfop', '5102', 'x', '2026-01-01', 'x', 'x', '{}')",
      "UPDATE public.fiscal_reference_codes SET attributes = '{\"a\":1}'",
      'DELETE FROM public.fiscal_reference_codes',
      "INSERT INTO public.fiscal_reference_loads (code_type, source, source_version, file_sha256, row_count, inserted_rows, updated_rows, closed_rows) VALUES ('cfop', 'x', 'x', repeat('a', 64), 1, 0, 0, 0)",
      "UPDATE public.fiscal_reference_loads SET source = 'x'",
      'DELETE FROM public.fiscal_reference_loads',
      'TRUNCATE public.fiscal_reference_loads',
    ];
    for (const statement of statements) {
      expect((await errorOf(asApp(() => app.query(statement)))).code, statement).toBe('42501');
    }
  });

  it('importa a amostra /2 com attributes e parent_code, grava a carga de cada tabela e não duplica na segunda vez', async () => {
    const dir = tempDir();
    writeFiscalDirectory(dir, sampleF4Tables().map((table) => ({ ...table, sourceVersion: `SINTETICO ${tag}` })));
    const loadsBefore = await count('fiscal_reference_loads');
    const first = await importFiscalReferenceDirectory(admin, dir);
    expect(first.tables.map((table) => [table.type, table.rows, table.inserted, table.updated, table.unchanged])).toEqual([
      ['uf', 2, 2, 0, 0], ['ibge_municipio', 3, 3, 0, 0], ['cfop', 2, 2, 0, 0], ['cst_ibscbs', 2, 2, 0, 0], ['cclasstrib', 3, 3, 0, 0],
    ]);
    expect(await count('fiscal_reference_codes')).toBe(12);
    const campinas = await admin.query<{ attributes: unknown; parent_code: string | null }>("SELECT attributes, parent_code FROM public.fiscal_reference_codes WHERE code_type = 'ibge_municipio' AND code = '3509502'");
    expect(campinas.rows[0]).toEqual({ attributes: {}, parent_code: 'SP' });
    const saoPaulo = await admin.query<{ attributes: unknown; parent_code: string | null }>("SELECT attributes, parent_code FROM public.fiscal_reference_codes WHERE code_type = 'ibge_municipio' AND code = '3550308'");
    expect(saoPaulo.rows[0]).toEqual({ attributes: { capital: true }, parent_code: 'SP' });
    const devolucao = await admin.query<{ attributes: unknown; parent_code: string | null }>("SELECT attributes, parent_code FROM public.fiscal_reference_codes WHERE code_type = 'cfop' AND code = '1202'");
    expect(devolucao.rows[0]).toEqual({ attributes: { abrangencia: 'interna', devolucao: true, direcao: 'entrada', remessa: false }, parent_code: null });

    const second = await importFiscalReferenceDirectory(admin, dir);
    expect(second.tables.map((table) => [table.type, table.inserted, table.updated, table.unchanged, table.closed])).toEqual([
      ['uf', 0, 0, 2, 0], ['ibge_municipio', 0, 0, 3, 0], ['cfop', 0, 0, 2, 0], ['cst_ibscbs', 0, 0, 2, 0], ['cclasstrib', 0, 0, 3, 0],
    ]);
    expect(await count('fiscal_reference_codes')).toBe(12);

    // Cada carga (duas, de 5 tabelas) deixou o seu registro, com o sha256 do arquivo e a contagem.
    expect(await count('fiscal_reference_loads')).toBe(loadsBefore + 10);
    const loads = await admin.query<{ code_type: string; source_version: string; file_sha256: string; row_count: number; inserted_rows: number; updated_rows: number; closed_rows: number; loaded_by: string }>(
      'SELECT code_type, source_version, file_sha256, row_count, inserted_rows, updated_rows, closed_rows, loaded_by FROM public.fiscal_reference_loads WHERE source_version = $1 ORDER BY loaded_at, code_type',
      [`SINTETICO ${tag}`],
    );
    expect(loads.rows).toHaveLength(10);
    expect(loads.rows.filter((row) => row.code_type === 'cfop').map((row) => [row.row_count, row.inserted_rows, row.updated_rows])).toEqual([[2, 2, 0], [2, 0, 0]]);
    for (const row of loads.rows) {
      expect(row.file_sha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(row.loaded_by.length).toBeGreaterThan(0);
    }
  });

  it('mudar só um atributo no arquivo atualiza só aquela linha', async () => {
    const dir = tempDir();
    const tables = sampleF4Tables().map((table) => ({ ...table, sourceVersion: `SINTETICO ${tag}` }));
    const cfop = tables.find((table) => table.tipo === 'cfop')!;
    cfop.rows = cfop.rows.map((row) => (row[0] === '5102'
      ? [row[0]!, row[1]!, row[2]!, row[3]!, '{"abrangencia":"interna","devolucao":false,"direcao":"saida","remessa":true}']
      : row));
    writeFiscalDirectory(dir, tables);
    const summary = await importFiscalReferenceDirectory(admin, dir);
    expect(summary.tables.find((table) => table.type === 'cfop')).toMatchObject({ inserted: 0, updated: 1, unchanged: 1 });
    expect(summary.tables.filter((table) => table.type !== 'cfop').every((table) => table.updated === 0 && table.inserted === 0)).toBe(true);
    const row = await admin.query<{ attributes: { remessa: boolean } }>("SELECT attributes FROM public.fiscal_reference_codes WHERE code_type = 'cfop' AND code = '5102'");
    expect(row.rows[0]!.attributes.remessa).toBe(true);
    // FIX-O1: arquivo SEM a coluna attributes não diz nada sobre ela; o que havia fica (antes, apagava).
    const noAttributes = tempDir();
    writeFiscalDirectory(noAttributes, [{ tipo: 'uf', rows: [['SP', 'São Paulo SINTETICO', '2000-01-01', ''], ['RJ', 'Rio de Janeiro SINTETICO', '2000-01-01', '']], sourceVersion: `SINTETICO ${tag}` }]);
    const kept = await importFiscalReferenceDirectory(admin, noAttributes);
    expect(kept.tables[0]).toMatchObject({ type: 'uf', updated: 0, unchanged: 2 });
    expect((await admin.query("SELECT attributes FROM public.fiscal_reference_codes WHERE code_type = 'uf' AND code = 'SP'")).rows[0]).toEqual({ attributes: { codigo_ibge: 35, regiao: 'sudeste' } });
    // Com a coluna presente e a célula vazia, a carga limpa de propósito: o arquivo manda no que traz.
    const emptyAttributes = tempDir();
    writeFiscalDirectory(emptyAttributes, [{ tipo: 'uf', header: [...BASE_COLUMNS, 'attributes'], rows: [['SP', 'São Paulo SINTETICO', '2000-01-01', '', ''], ['RJ', 'Rio de Janeiro SINTETICO', '2000-01-01', '', '']], sourceVersion: `SINTETICO ${tag}` }]);
    const cleared = await importFiscalReferenceDirectory(admin, emptyAttributes);
    expect(cleared.tables[0]).toMatchObject({ type: 'uf', updated: 2 });
    expect((await admin.query("SELECT attributes FROM public.fiscal_reference_codes WHERE code_type = 'uf' AND code = 'SP'")).rows[0]).toEqual({ attributes: {} });
  });

  it('FIX-O1: carga /2 com attributes e parent_code → recarga /1 da mesma tabela → attributes e parent_code preservados', async () => {
    const v2 = tempDir();
    writeFiscalDirectory(v2, [{
      tipo: 'cclasstrib',
      header: [...BASE_COLUMNS, 'attributes', 'parent_code'],
      rows: [['000001', 'Tributação integral SINTETICO', '2026-01-01', '', '{"reducao_base":false}', '000']],
      sourceVersion: `SINTETICO ${tag} fixo1`,
    }]);
    await importFiscalReferenceDirectory(admin, v2);
    const v1 = tempDir();
    writeFiscalDirectory(v1, [{
      tipo: 'cclasstrib',
      rows: [['000001', 'Tributação integral SINTETICO (descrição nova)', '2026-01-01', '2026-12-31']],
      sourceVersion: `SINTETICO ${tag} fixo1 v1`,
    }], { format: 'dz23-tabelas-fiscais/1' });
    const reload = await importFiscalReferenceDirectory(admin, v1);
    expect(reload.tables[0]).toMatchObject({ type: 'cclasstrib', updated: 1 });
    const row = await admin.query<{ description: string; valid_to: string | null; source_version: string; attributes: unknown; parent_code: string | null }>(
      "SELECT description, valid_to::text, source_version, attributes, parent_code FROM public.fiscal_reference_codes WHERE code_type = 'cclasstrib' AND code = '000001' AND valid_from = '2026-01-01'",
    );
    expect(row.rows[0]).toEqual({
      description: 'Tributação integral SINTETICO (descrição nova)',
      valid_to: '2026-12-31',
      source_version: `SINTETICO ${tag} fixo1 v1`,
      attributes: { reducao_base: false },
      parent_code: '000',
    });
  });

  it('o manifesto /1 da F2 continua carregando (attributes {} e parent_code nulo) e grava a carga', async () => {
    const loadsBefore = await count('fiscal_reference_loads');
    const summary = await importFiscalReferenceDirectory(admin, legacyFixtures);
    expect(summary.tables.map((table) => [table.type, table.rows])).toEqual([['ncm', 50], ['cest', 50], ['nbs', 50], ['cclasstrib', 50]]);
    expect(await count('fiscal_reference_loads')).toBe(loadsBefore + 4);
    expect(await count('fiscal_reference_codes', "code_type IN ('ncm', 'cest', 'nbs') AND attributes = '{}'::jsonb AND parent_code IS NULL")).toBe(150);
    // A carga da F2 tinha cClassTrib sem pai; a F4 amostra usa o mesmo tipo com pai: o arquivo manda.
    expect(await count('fiscal_reference_codes', "code_type = 'cclasstrib' AND parent_code IS NULL")).toBeGreaterThan(0);
  });

  it('o banco recusa a forma errada de código, attributes que não é objeto ou grande demais e parent_code mal formado', async () => {
    const cases: Array<[string, string, string]> = [
      ['cfop 4102', 'cfop', '4102'],
      ['cfop 510', 'cfop', '510'],
      ['uf minúscula', 'uf', 'sp'],
      ['uf com dígito', 'uf', 'S1'],
      ['ibge com 6 dígitos', 'ibge_municipio', '355030'],
      ['lc116 com ponto', 'lc116', '01.07'],
      ['ind_op com 5 dígitos', 'ind_op', '01010'],
      ['tipo desconhecido', 'cte', '123'],
    ];
    for (const [label, type, code] of cases) {
      expect((await errorOf(insertCode(type, code))).code, label).toBe('23514');
    }
    for (const [label, json] of [['lista', '[1]'], ['texto', '"x"'], ['número', '1'], ['null JSON', 'null'], ['maior que 8 KB', JSON.stringify({ x: 'y'.repeat(8300) })]] as const) {
      expect((await errorOf(insertCode('cfop', '5102', ', attributes', `, '${json}'::jsonb`))).code, label).toBe('23514');
    }
    expect((await errorOf(insertCode('ibge_municipio', '3550308', ', parent_code', ", 'sp'"))).code).toBe('23514');
    expect((await errorOf(insertCode('ibge_municipio', '3550308', ', parent_code', ", ''"))).code).toBe('23514');
    expect((await errorOf(insertCode('ibge_municipio', '3550308', ', parent_code', `, '${'A'.repeat(13)}'`))).code).toBe('23514');
    // E aceita o que é certo, com o limite de 4 KB do importador folgado dentro dos 8 KB do banco.
    await admin.query('DELETE FROM public.fiscal_reference_codes WHERE code_type = $1', ['lc116']);
    await insertCode('lc116', '0107', ', attributes', `, '${JSON.stringify({ x: 'y'.repeat(4096) })}'::jsonb`);
    await insertCode('uf', 'ZZ', ', parent_code', ", 'BR'");
    await admin.query("DELETE FROM public.fiscal_reference_codes WHERE (code_type = 'lc116' AND code = '0107') OR (code_type = 'uf' AND code = 'ZZ')");
  });

  it('fiscal_reference_loads é só-inserção: UPDATE, DELETE e TRUNCATE recusados até para o migrador', async () => {
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
    const updateError = await errorOf(admin.query("UPDATE public.fiscal_reference_loads SET source = 'x'"));
    expect(updateError.code).toBe('42501');
    expect(updateError.message).toContain('DZ23_FISCAL_REFERENCE_LOADS_APPEND_ONLY');
    expect((await errorOf(admin.query('DELETE FROM public.fiscal_reference_loads'))).code).toBe('42501');
    expect((await errorOf(admin.query('TRUNCATE public.fiscal_reference_loads'))).code).toBe('42501');
    const invalid = await errorOf(admin.query("INSERT INTO public.fiscal_reference_loads (code_type, source, source_version, file_sha256, row_count, inserted_rows, updated_rows, closed_rows) VALUES ('cfop', 'x', 'x', 'ABC', 1, 0, 0, 0)"));
    expect(invalid.code).toBe('23514');
  });

  it('dz23_app lê as cargas com escopo de inquilino; sem escopo não vê nenhuma', async () => {
    const total = await count('fiscal_reference_loads');
    expect(total).toBeGreaterThan(0);
    const countSql = 'SELECT count(*)::int AS n FROM public.fiscal_reference_loads';
    expect((await asApp(() => app.query<{ n: number }>(countSql))).rows[0]!.n).toBe(total);
    expect((await asApp(() => app.query<{ n: number }>(countSql), null)).rows[0]!.n).toBe(0);
    expect((await asApp(() => app.query<{ n: number }>(countSql), '')).rows[0]!.n).toBe(0);
  });

  it('o histórico diz qual versão estava carregada em cada data (cargas de versões diferentes ficam todas)', async () => {
    const first = tempDir();
    writeFiscalDirectory(first, [{ tipo: 'cst_icms', rows: [['00', 'Tributada integralmente SINTETICO', '2000-01-01', '']], sourceVersion: `SINTETICO ${tag} v1` }]);
    const second = tempDir();
    writeFiscalDirectory(second, [{ tipo: 'cst_icms', rows: [['00', 'Tributada integralmente SINTETICO', '2000-01-01', ''], ['10', 'Tributada com cobrança de ST SINTETICO', '2000-01-01', '']], sourceVersion: `SINTETICO ${tag} v2` }]);
    await importFiscalReferenceDirectory(admin, first);
    await importFiscalReferenceDirectory(admin, second);
    const loads = await admin.query<{ source_version: string; row_count: number }>(
      "SELECT source_version, row_count FROM public.fiscal_reference_loads WHERE code_type = 'cst_icms' AND source_version LIKE $1 ORDER BY loaded_at, source_version",
      [`SINTETICO ${tag} v%`],
    );
    expect(loads.rows).toEqual([{ source_version: `SINTETICO ${tag} v1`, row_count: 1 }, { source_version: `SINTETICO ${tag} v2`, row_count: 2 }]);
    // A linha do código 00 passou para a versão 2 (mesma chave), a 10 entrou: a tabela de códigos guarda o estado atual.
    const rows = await admin.query<{ code: string; source_version: string }>("SELECT code, source_version FROM public.fiscal_reference_codes WHERE code_type = 'cst_icms' ORDER BY code");
    expect(rows.rows).toEqual([{ code: '00', source_version: `SINTETICO ${tag} v2` }, { code: '10', source_version: `SINTETICO ${tag} v2` }]);
  });

  it('findValid e search leem a vigência da data pedida, com atributos e pai, pelo dz23_app no escopo do inquilino', async () => {
    await admin.query('DELETE FROM public.fiscal_reference_codes');
    const dir = tempDir();
    writeFiscalDirectory(dir, sampleF4Tables());
    await importFiscalReferenceDirectory(admin, dir);
    await admin.query(
      "INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, valid_to, source, source_version, attributes, parent_code) VALUES ('cclasstrib', '200001', 'Alíquota reduzida em 40% SINTETICO', '2025-01-01', '2025-12-31', 'SINTETICO', 'SINTETICO v0', '{\"reducao\":40}', '200')",
    );
    const in2025 = await repository.findValid('cclasstrib', '200001', '2025-06-30', 'tenant-f4b1');
    expect(in2025).toMatchObject({ type: 'cclasstrib', code: '200001', description: 'Alíquota reduzida em 40% SINTETICO', validFrom: '2025-01-01', validTo: '2025-12-31', attributes: { reducao: 40 }, parentCode: '200', sourceVersion: 'SINTETICO v0' });
    const in2026 = await repository.findValid('cclasstrib', '200001', '2026-06-30', 'tenant-f4b1');
    expect(in2026).toMatchObject({ description: 'Alíquota reduzida em 60% SINTETICO', validFrom: '2026-01-01', validTo: '2026-12-31', parentCode: '200' });
    expect(await repository.findValid('cclasstrib', '200001', '2027-01-01', 'tenant-f4b1')).toBeNull();
    expect(await repository.findValid('cclasstrib', '200001', '2024-12-31', 'tenant-f4b1')).toBeNull();
    expect((await repository.findValid('cfop', '5102', '2026-12-10', 'tenant-f4b1'))?.attributes).toEqual({ abrangencia: 'interna', devolucao: false, direcao: 'saida', remessa: false });

    expect((await repository.search('cfop', 'devolução', '2026-12-10', 'tenant-f4b1')).map((entry) => entry.code)).toEqual(['1202']);
    expect((await repository.search('cfop', '51', '2026-12-10', 'tenant-f4b1')).map((entry) => entry.code)).toEqual(['5102']);
    expect((await repository.search('ibge_municipio', 'campinas', '2026-12-10', 'tenant-f4b1')).map((entry) => [entry.code, entry.parentCode])).toEqual([['3509502', 'SP']]);
    expect((await repository.search('uf', 'rio de janeiro', '2026-12-10', 'tenant-f4b1')).map((entry) => entry.code)).toEqual(['RJ']);
    expect((await repository.search('cclasstrib', 'alíquota reduzida', '2025-06-30', 'tenant-f4b1')).map((entry) => entry.code)).toEqual(['200001']);
    expect((await repository.search('cclasstrib', 'alíquota reduzida', '2027-06-30', 'tenant-f4b1')).map((entry) => entry.code)).toEqual(['200002']);
    expect(await repository.search('cfop', '_%', '2026-12-10', 'tenant-f4b1')).toEqual([]);
    await expect(repository.findValid('cfop', '5102', '', 'tenant-f4b1')).rejects.toThrow('FISCAL_REFERENCE_DATE_INVALID');
    await expect(repository.search('cfop', 'venda', '10/12/2026', 'tenant-f4b1')).rejects.toThrow('FISCAL_REFERENCE_DATE_INVALID');
  });

  it('o down, rodado à mão numa transação, devolve o estado da F2 (e a transação desfeita preserva tudo)', async () => {
    expect(downSql.length).toBeGreaterThan(0);
    // Sem a chave, o down recusa porque há cargas e linhas de tipo novo.
    await admin.query('BEGIN');
    const refused = await errorOf(admin.query(downSql));
    await admin.query('ROLLBACK');
    expect(refused.message).toContain('DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_DOWN_HAS_ROWS');
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.allow_fiscal_reference_down_data_loss', 'on', true)");
      await admin.query(downSql);
      const columns = await admin.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'fiscal_reference_codes' AND column_name IN ('attributes', 'parent_code')");
      expect(columns.rows[0]).toEqual({ n: 0 });
      expect((await admin.query("SELECT to_regclass('public.fiscal_reference_loads') AS t")).rows[0]).toEqual({ t: null });
      expect((await admin.query("SELECT count(*)::int AS n FROM public.fiscal_reference_codes WHERE code_type NOT IN ('ncm', 'cest', 'nbs', 'cclasstrib')")).rows[0]).toEqual({ n: 0 });
      expect((await admin.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'fiscal_reference_codes_type_check'")).rows[0]!.def).toContain("'cclasstrib'::text])");
      expect((await errorOf(admin.query("INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, source, source_version) VALUES ('cfop', '5102', 'x', '2026-01-01', 'x', 'x')"))).code).toBe('23514');
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await count('fiscal_reference_loads')).toBeGreaterThan(0);
    expect(await count('fiscal_reference_codes', "code_type = 'cfop'")).toBeGreaterThan(0);
  });
});
