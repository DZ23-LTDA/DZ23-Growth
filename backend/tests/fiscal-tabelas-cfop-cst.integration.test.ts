import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresFiscalReferenceRepository, importFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F4-B2 no Postgres real (banco descartável dz23_f4_b2; migrações até a F4-B1): os seis CSV oficiais de CFOP e
 * CST/CSOSN entram pelo importador da F2/B1, a segunda carga não duplica nem altera nada, os atributos e a
 * vigência chegam ao banco como no arquivo, cada carga deixa uma linha em fiscal_reference_loads e o app só lê.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const dataDir = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));
const TIPOS = ['cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs'] as const;
const CONTAGENS: Record<(typeof TIPOS)[number], number> = { cfop: 619, cst_icms: 11, csosn: 10, cst_ipi: 14, cst_pis_cofins: 33, cst_ibscbs: 18 };

type PgError = { code?: string; message?: string };

describeWithDatabase('F4-B2: CFOP e CST/CSOSN no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const temps: string[] = [];
  let database: DatabaseService;
  let repository: PostgresFiscalReferenceRepository;
  let directory = '';
  let cargasAntes = 0;
  const hashes = new Map<string, string>();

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
    directory = mkdtempSync(join(tmpdir(), 'dz23-f4b2-int-'));
    temps.push(directory);
    const tabelas = TIPOS.map((tipo) => {
      const gz = readFileSync(join(dataDir, `${tipo}.csv.gz`));
      cpSync(join(dataDir, `${tipo}.csv.gz`), join(directory, `${tipo}.csv.gz`));
      hashes.set(tipo, createHash('sha256').update(gz).digest('hex'));
      return { tipo, arquivo: `${tipo}.csv.gz`, sha256: hashes.get(tipo)!, linhas: gunzipSync(gz).toString('utf8').trimEnd().split('\n').length - 1, source: `Fonte oficial (${tipo})`, source_version: `Versão (${tipo})` };
    });
    writeFileSync(join(directory, 'manifesto.json'), JSON.stringify({ formato: 'dz23-tabelas-fiscais/2', data_referencia: '2026-12-10', tabelas }));
    await admin.query('DELETE FROM public.fiscal_reference_codes WHERE code_type = ANY($1::text[])', [[...TIPOS]]);
    cargasAntes = Number((await admin.query<{ n: string }>('SELECT count(*)::text AS n FROM public.fiscal_reference_loads WHERE code_type = ANY($1::text[])', [[...TIPOS]])).rows[0]!.n);
  });

  afterAll(async () => {
    await admin.query('DELETE FROM public.fiscal_reference_codes WHERE code_type = ANY($1::text[])', [[...TIPOS]]).catch(() => undefined);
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

  async function asApp<T>(work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', 'tenant-b2', true), set_config('dz23.company_id', 'empresa-a', true)");
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  async function counts(): Promise<Record<string, number>> {
    const { rows } = await admin.query<{ code_type: string; n: string }>(
      'SELECT code_type, count(*)::text AS n FROM public.fiscal_reference_codes WHERE code_type = ANY($1::text[]) GROUP BY code_type',
      [[...TIPOS]],
    );
    return Object.fromEntries(rows.map((row) => [row.code_type, Number(row.n)]));
  }

  it('importa os seis arquivos e a segunda carga não duplica nem altera nada', async () => {
    const first = await importFiscalReferenceDirectory(admin, directory);
    expect(first.tables.map((table) => [table.type, table.rows, table.inserted, table.updated])).toEqual(TIPOS.map((tipo) => [tipo, CONTAGENS[tipo], CONTAGENS[tipo], 0]));
    expect(await counts()).toEqual(CONTAGENS);
    const second = await importFiscalReferenceDirectory(admin, directory);
    expect(second.tables.map((table) => [table.type, table.inserted, table.updated, table.unchanged, table.closed])).toEqual(TIPOS.map((tipo) => [tipo, 0, 0, CONTAGENS[tipo], 0]));
    expect(await counts()).toEqual(CONTAGENS);
  });

  it('cada carga grava uma linha em fiscal_reference_loads por tabela, com o sha256 do arquivo', async () => {
    const todas = await admin.query<{ code_type: string; file_sha256: string; row_count: number; inserted_rows: number }>(
      'SELECT code_type, file_sha256, row_count, inserted_rows FROM public.fiscal_reference_loads WHERE code_type = ANY($1::text[]) ORDER BY loaded_at, load_id',
      [[...TIPOS]],
    );
    const rows = todas.rows.slice(cargasAntes);
    expect(rows).toHaveLength(TIPOS.length * 2);
    for (const tipo of TIPOS) {
      const cargas = rows.filter((row) => row.code_type === tipo);
      expect(cargas.map((row) => [row.file_sha256, row.row_count, row.inserted_rows]), tipo).toEqual([
        [hashes.get(tipo), CONTAGENS[tipo], CONTAGENS[tipo]],
        [hashes.get(tipo), CONTAGENS[tipo], 0],
      ]);
    }
  });

  it('guarda attributes, vigência e página de origem do jeito que o arquivo diz', async () => {
    const um = async (tipo: string, codigo: string) => (await admin.query<{ description: string; valid_from: string; valid_to: string | null; attributes: Record<string, unknown>; parent_code: string | null }>(
      "SELECT description, to_char(valid_from, 'YYYY-MM-DD') AS valid_from, to_char(valid_to, 'YYYY-MM-DD') AS valid_to, attributes, parent_code FROM public.fiscal_reference_codes WHERE code_type = $1 AND code = $2",
      [tipo, codigo],
    )).rows;
    const cfop = await um('cfop', '5102');
    expect(cfop).toHaveLength(1);
    expect(cfop[0]).toMatchObject({ valid_from: '2006-01-01', valid_to: null, parent_code: null });
    expect(cfop[0]!.attributes).toMatchObject({ direcao: 'saida', abrangencia: 'interna', devolucao: false, remessa: false });
    expect((await um('cfop', '1202'))[0]!.attributes).toMatchObject({ direcao: 'entrada', devolucao: true });
    expect((await um('csosn', '102'))[0]).toMatchObject({ description: 'Tributada pelo Simples Nacional sem permissão de crédito', valid_from: '2020-11-01' });
    expect((await um('cst_icms', '60'))[0]!.attributes).toEqual({ paginas_pdf: [34, 40], st_anterior: true });
    expect((await um('cst_ibscbs', '000'))[0]).toMatchObject({ valid_from: '2026-01-01', valid_to: null });
  });

  it('a consulta com data (findValid) respeita a vigência de cada tabela', async () => {
    const dia = async (tipo: 'cfop' | 'cst_icms' | 'cst_ibscbs', codigo: string, em: string) => repository.findValid(tipo, codigo, em, 'tenant-b2');
    expect((await dia('cfop', '5102', '2026-12-10'))?.attributes).toMatchObject({ direcao: 'saida' });
    expect(await dia('cfop', '5102', '2005-12-31')).toBeNull();
    expect((await dia('cst_icms', '00', '2026-12-10'))?.description).toBe('Tributada integralmente');
    expect(await dia('cst_icms', '00', '2020-10-31')).toBeNull();
    expect(await dia('cst_ibscbs', '000', '2025-12-31')).toBeNull();
    expect((await dia('cst_ibscbs', '000', '2026-01-01'))?.description).toBe('Tributação integral');
  });

  it('dz23_app lê os seis tipos com escopo de inquilino e não grava nem apaga nada', async () => {
    const lidos = await asApp(async () => (await app.query<{ code_type: string; n: string }>(
      'SELECT code_type, count(*)::text AS n FROM public.fiscal_reference_codes WHERE code_type = ANY($1::text[]) GROUP BY code_type',
      [[...TIPOS]],
    )).rows);
    expect(Object.fromEntries(lidos.map((row) => [row.code_type, Number(row.n)]))).toEqual(CONTAGENS);
    const insert = await errorOf(asApp(() => app.query("INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, source, source_version) VALUES ('cfop', '5999', 'x', '2026-01-01', 'x', 'x')")));
    const update = await errorOf(asApp(() => app.query("UPDATE public.fiscal_reference_codes SET description = 'adulterada' WHERE code_type = 'cfop' AND code = '5102'")));
    const remove = await errorOf(asApp(() => app.query("DELETE FROM public.fiscal_reference_codes WHERE code_type = 'cst_icms'")));
    expect([insert.code, update.code, remove.code]).toEqual(['42501', '42501', '42501']);
    expect((await admin.query("SELECT description FROM public.fiscal_reference_codes WHERE code_type = 'cfop' AND code = '5102'")).rows[0]!.description).toMatch(/^Venda de mercadoria/u);
  });

  it('o mesmo CFOP com outra descrição no arquivo atualiza a linha e uma nova carga idêntica volta a não mudar nada', async () => {
    const original = readFileSync(join(directory, 'cfop.csv.gz'));
    const alterado = Buffer.from(gunzipSync(original).toString('utf8').replace('Compra para comercialização.', 'Compra para comercialização (texto alterado SINTETICO).'), 'utf8');
    const dir = mkdtempSync(join(tmpdir(), 'dz23-f4b2-int2-'));
    temps.push(dir);
    writeFileSync(join(dir, 'cfop.csv'), alterado);
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({
      formato: 'dz23-tabelas-fiscais/2',
      data_referencia: '2026-12-10',
      tabelas: [{ tipo: 'cfop', arquivo: 'cfop.csv', sha256: createHash('sha256').update(alterado).digest('hex'), linhas: 619, source: 'Fonte oficial (cfop)', source_version: 'Versão (cfop)' }],
    }));
    const carga = await importFiscalReferenceDirectory(admin, dir);
    expect(carga.tables.map((table) => [table.type, table.inserted, table.updated, table.unchanged])).toEqual([['cfop', 0, 1, 618]]);
    expect((await admin.query("SELECT description FROM public.fiscal_reference_codes WHERE code_type = 'cfop' AND code = '1102'")).rows[0]!.description).toMatch(/texto alterado SINTETICO/u);
    // volta ao arquivo oficial: a descrição é restaurada (o `source` também), sem duplicar nada
    await importFiscalReferenceDirectory(admin, directory);
    expect((await admin.query("SELECT description FROM public.fiscal_reference_codes WHERE code_type = 'cfop' AND code = '1102'")).rows[0]!.description).toBe('Compra para comercialização.');
    expect(await counts()).toEqual(CONTAGENS);
  });
});
