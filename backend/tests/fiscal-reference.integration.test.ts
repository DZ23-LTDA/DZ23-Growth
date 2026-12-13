import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  FiscalReferenceService,
  PostgresFiscalReferenceRepository,
  importFiscalReferenceDirectory,
} from '../api/src/fiscal-reference/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F2-A5 no Postgres real (migração 20261202000300_f2_tabelas_fiscais_referencia.sql), banco
 * descartável dz23_f2_a5:
 *   - dz23_app só LÊ (INSERT/UPDATE/DELETE recusados) e só com escopo de inquilino na transação;
 *   - o script importa a amostra duas vezes sem duplicar (2ª vez: nada inserido nem alterado);
 *   - descrição mudada no arquivo atualiza a linha; --fechar-ausentes encerra o que saiu da tabela;
 *   - a busca do serviço usa a normalização do banco (sem acento) e o prefixo do código.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const fixtures = fileURLToPath(new URL('./fixtures/tabelas-fiscais/', import.meta.url));

type PgError = { code?: string; message?: string };

describeWithDatabase('F2-A5: tabelas fiscais de referência no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const temps: string[] = [];
  let database: DatabaseService;
  let service: FiscalReferenceService;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '5',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    service = new FiscalReferenceService({ repository: new PostgresFiscalReferenceRepository(database) });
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

  async function asApp<T>(work: () => Promise<T>, tenantId: string | null = 'tenant-a5'): Promise<T> {
    await app.query('BEGIN');
    try {
      if (tenantId !== null) await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', 'empresa-a', true)", [tenantId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  async function total(): Promise<number> {
    return Number((await admin.query<{ n: string }>('SELECT count(*)::text AS n FROM public.fiscal_reference_codes')).rows[0]!.n);
  }

  function copyFixtures(): string {
    const dir = mkdtempSync(join(tmpdir(), 'dz23-a5-int-'));
    temps.push(dir);
    cpSync(fixtures, dir, { recursive: true });
    return dir;
  }

  function rewrite(dir: string, type: string, transform: (csv: string) => string): void {
    const manifest = JSON.parse(readFileSync(join(dir, 'manifesto.json'), 'utf8')) as { tabelas: Array<{ tipo: string; arquivo: string; sha256: string; bytes: number; linhas: number }> };
    const entry = manifest.tabelas.find((table) => table.tipo === type)!;
    const content = Buffer.from(transform(readFileSync(join(dir, entry.arquivo), 'utf8')), 'utf8');
    writeFileSync(join(dir, entry.arquivo), content);
    entry.sha256 = createHash('sha256').update(content).digest('hex');
    entry.bytes = content.length;
    entry.linhas = content.toString('utf8').trimEnd().split('\n').length - 1;
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify(manifest));
  }

  it('o app roda como dz23_app e só tem SELECT; demais papéis de execução e PUBLIC, nada', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const { rows } = await admin.query(`
      SELECT has_table_privilege('dz23_app', 'public.fiscal_reference_codes', 'SELECT') AS app_select,
             has_table_privilege('dz23_app', 'public.fiscal_reference_codes', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS app_write,
             has_table_privilege('dz23_scheduler', 'public.fiscal_reference_codes', 'SELECT,INSERT,UPDATE,DELETE') AS scheduler_any,
             has_table_privilege('dz23_omnichannel_worker', 'public.fiscal_reference_codes', 'SELECT,INSERT,UPDATE,DELETE') AS worker_any,
             has_table_privilege('public', 'public.fiscal_reference_codes', 'SELECT,INSERT,UPDATE,DELETE') AS public_any,
             (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.fiscal_reference_codes'::regclass) AS rls_forced
    `);
    expect(rows[0]).toEqual({ app_select: true, app_write: false, scheduler_any: false, worker_any: false, public_any: false, rls_forced: true });
  });

  it('o script importa a amostra duas vezes sem duplicar (a 2ª não insere nem altera nada)', async () => {
    const first = await importFiscalReferenceDirectory(admin, fixtures);
    expect(first.tables.map((table) => [table.type, table.rows, table.inserted, table.updated])).toEqual([
      ['ncm', 50, 50, 0], ['cest', 50, 50, 0], ['nbs', 50, 50, 0], ['cclasstrib', 50, 50, 0],
    ]);
    expect(await total()).toBe(200);
    const second = await importFiscalReferenceDirectory(admin, fixtures);
    expect(second.tables.map((table) => [table.type, table.inserted, table.updated, table.unchanged, table.closed])).toEqual([
      ['ncm', 0, 0, 50, 0], ['cest', 0, 0, 50, 0], ['nbs', 0, 0, 50, 0], ['cclasstrib', 0, 0, 50, 0],
    ]);
    expect(await total()).toBe(200);
    const stored = await admin.query<{ search_text: string; source: string; source_version: string }>(
      "SELECT search_text, source, source_version FROM public.fiscal_reference_codes WHERE code_type = 'ncm' AND code = '10063021'",
    );
    expect(stored.rows[0]!.search_text).toMatch(/^10063021 arroz > .*nao parboilizado > polido ou brunido$/u); // unaccent troca › por >
    expect(stored.rows[0]!.source).toMatch(/Siscomex/u);
    expect(stored.rows[0]!.source_version).toMatch(/AMOSTRA/u);
  });

  it('dz23_app não grava: INSERT, UPDATE e DELETE recusados (42501), mesmo com escopo', async () => {
    const insert = await errorOf(asApp(() => app.query(
      "INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, source, source_version) VALUES ('ncm', '12345678', 'x', '2026-01-01', 'x', 'x')",
    )));
    expect(insert.code).toBe('42501');
    const update = await errorOf(asApp(() => app.query("UPDATE public.fiscal_reference_codes SET description = 'x' WHERE code = '10063021'")));
    expect(update.code).toBe('42501');
    const remove = await errorOf(asApp(() => app.query("DELETE FROM public.fiscal_reference_codes WHERE code = '10063021'")));
    expect(remove.code).toBe('42501');
    expect(await total()).toBe(200);
  });

  it('dz23_app lê com escopo de inquilino; sem escopo (ou vazio) não vê nenhuma linha', async () => {
    const count = 'SELECT count(*)::int AS n FROM public.fiscal_reference_codes';
    expect((await asApp(() => app.query<{ n: number }>(count))).rows[0]!.n).toBe(200);
    expect((await asApp(() => app.query<{ n: number }>(count), null)).rows[0]!.n).toBe(0);
    expect((await asApp(() => app.query<{ n: number }>(count), '')).rows[0]!.n).toBe(0);
  });

  it('a busca do serviço acha "arroz" (1006.xx), ignora acento e aceita prefixo de código', async () => {
    const scope = { tenantId: 'tenant-a5' };
    const on = '2026-12-01'; // F4-B6: a data do fato é sempre informada (o serviço não tem relógio)
    const rice = await service.search(scope, { type: 'ncm', q: 'arroz', on });
    expect(rice.items.map((item) => item.code)).toEqual(expect.arrayContaining(['10061010', '10063021', '10064000']));
    expect(rice.items.length).toBeLessThanOrEqual(20);
    const accents = await service.search(scope, { type: 'ncm', q: 'NAO parboilizado', on });
    expect(accents.items.map((item) => item.code)).toEqual(['10061092', '10062020', '10063021', '10063029']);
    const prefix = await service.search(scope, { type: 'ncm', q: '1006.30', on });
    expect(prefix.items.map((item) => item.code)).toEqual(['10063011', '10063019', '10063021', '10063029']);
    const literal = await service.search(scope, { type: 'ncm', q: '_%', on });
    expect(literal.items).toEqual([]);
    expect(await service.lookup(scope, { type: 'cclasstrib', code: '000001', on }))
      .toMatchObject({ code: '000001', description: 'Situações tributadas integralmente pelo IBS e CBS.', valid: true, validOn: on, validFrom: '2026-01-01', validTo: null });
    expect(await service.lookup(scope, { type: 'cclasstrib', code: '000005', on }))
      .toMatchObject({ code: '000005', description: 'Consumo do bem pelo fabricante', valid: false, validOn: on });
    expect((await errorOf(service.lookup(scope, { type: 'ncm', code: '99999999', on }))).code).toBe('FISCAL_CODE_NOT_FOUND');
    expect(await service.hasTable(scope, 'ncm')).toBe(true);
  });

  it('descrição mudada no arquivo atualiza a linha; --fechar-ausentes encerra o código que saiu e a volta reabre', async () => {
    const changed = copyFixtures();
    rewrite(changed, 'nbs', (csv) => csv.replace('de um e dois pavimentos', 'de um ou dois pavimentos'));
    const updated = await importFiscalReferenceDirectory(admin, changed);
    expect(updated.tables.find((table) => table.type === 'nbs')).toMatchObject({ inserted: 0, updated: 1, unchanged: 49 });
    expect((await admin.query("SELECT description FROM public.fiscal_reference_codes WHERE code_type = 'nbs' AND code = '101011100'")).rows[0])
      .toEqual({ description: 'Serviços de construção de edificações residenciais de um ou dois pavimentos' });

    const reduced = copyFixtures();
    rewrite(reduced, 'cest', (csv) => csv.split('\n').filter((line) => !line.startsWith('0100100;')).join('\n'));
    const withoutClose = await importFiscalReferenceDirectory(admin, reduced);
    expect(withoutClose.tables.find((table) => table.type === 'cest')?.closed).toBe(0);
    const closing = await importFiscalReferenceDirectory(admin, reduced, { closeMissing: true, referenceDate: '2026-12-02' });
    expect(closing.tables.find((table) => table.type === 'cest')?.closed).toBe(1);
    expect(closing.tables.find((table) => table.type === 'ncm')?.closed).toBe(0);
    const closedRow = await admin.query("SELECT valid_to::text FROM public.fiscal_reference_codes WHERE code_type = 'cest' AND code = '0100100'");
    expect(closedRow.rows[0]).toEqual({ valid_to: '2026-12-01' });
    expect(await total()).toBe(200);

    const reopened = await importFiscalReferenceDirectory(admin, fixtures);
    expect(reopened.tables.find((table) => table.type === 'cest')).toMatchObject({ updated: 1, inserted: 0 });
    expect((await admin.query("SELECT valid_to FROM public.fiscal_reference_codes WHERE code_type = 'cest' AND code = '0100100'")).rows[0]).toEqual({ valid_to: null });
  });

  it('o banco recusa código fora do formato do tipo e vigência invertida, até do migrador', async () => {
    const badCode = await errorOf(admin.query(
      "INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, source, source_version) VALUES ('cest', '12345678', 'x', '2026-01-01', 'x', 'x')",
    ));
    expect(badCode.code).toBe('23514');
    const inverted = await errorOf(admin.query(
      "INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, valid_to, source, source_version) VALUES ('cest', '1234567', 'x', '2026-01-02', '2026-01-01', 'x', 'x')",
    ));
    expect(inverted.code).toBe('23514');
  });
});
