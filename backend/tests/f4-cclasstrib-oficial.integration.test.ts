import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresFiscalReferenceRepository, importFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { SUPERSEDED_MARK, SupersedeError, parseDivergenceTsv, renderImpactReport, supersedeReferenceVersion } from '../scripts/tabelas-fiscais/substituir-versao-anterior.js';
import { validEnv } from './helpers/env.js';
import { BASE_COLUMNS, writeFiscalDirectory } from './helpers/fiscal-reference-fixture.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F4-B4 no Postgres real, banco descartável dz23_f4_b4: troca da versão antiga do cClassTrib (a da F2,
 * com início em 2027-01-01) pela oficial (início em 2026-01-01) SEM apagar código que produto usa.
 * Tudo SINTETICO: nenhuma linha oficial nem real; os códigos são os da cena, não os da tabela.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const OLD_SHA = 'f0424c7dcd616888bceb31a38154c1225a51e28e907886f0e6654080d346ec7e';

describeWithDatabase('F4-B4: troca da versão antiga do cClassTrib pela oficial no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  // fiscal_reference_loads é só-inserção: cada teste usa nomes novos para contar só as suas cargas
  let tag = '';
  let tenantId = '';
  let OLD = '';
  let NEW = '';
  const temps: string[] = [];
  let database: DatabaseService;
  let repository: PostgresFiscalReferenceRepository;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '5',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    repository = new PostgresFiscalReferenceRepository(database);
    // banco descartável dz23_f4_b4: o cClassTrib começa vazio (as chaves são tipo + código + início de vigência)
    await admin.query("DELETE FROM public.fiscal_reference_codes WHERE code_type = 'cclasstrib'");
  });

  afterAll(async () => {
    await clean().catch(() => undefined);
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function clean(): Promise<void> {
    await admin.query("DELETE FROM public.catalog_items WHERE tenant_id LIKE 'tenant-b4-%'");
    await admin.query("DELETE FROM public.fiscal_reference_codes WHERE code_type = 'cclasstrib' AND source_version LIKE 'SINTETICO B4 %'");
  }

  async function insertOld(code: string, description: string, source = `SINTETICO B4 fonte antiga ${tag}`, version = OLD, validFrom = '2027-01-01'): Promise<void> {
    await admin.query(
      `INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, source, source_version)
       VALUES ('cclasstrib', $1, $2, $5, $3, $4)`,
      [code, description, source, version, validFrom],
    );
  }

  async function insertProduct(sku: string, code: string, deleted = false): Promise<string> {
    const result = await admin.query(
      `INSERT INTO public.catalog_items (tenant_id, company_id, type, format, name, sku, unit, owner_id, cclasstrib, deleted_at)
       VALUES ($1, 'empresa-a', 'produto', 'simples', $2, $3, 'UN', 'dono', $4, CASE WHEN $5::boolean THEN now() ELSE NULL END) RETURNING id::text AS id`,
      [tenantId, `Produto ${sku} SINTETICO`, sku, code, deleted],
    );
    return (result.rows[0] as { id: string }).id;
  }

  async function loadNew(extraRows: string[][] = []): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'dz23-f4b4-db-'));
    temps.push(dir);
    writeFiscalDirectory(dir, [{
      tipo: 'cclasstrib',
      header: [...BASE_COLUMNS, 'attributes', 'parent_code'],
      rows: [
        ['000001', 'Nova A SINTETICO', '2026-01-01', '', '{"ind_nfse":1}', '000'],
        ['000002', 'Igual SINTETICO', '2026-01-01', '', '', '000'],
        ['000003', 'Só nova SINTETICO', '2026-01-01', '', '', '000'],
        ...extraRows,
      ],
      sourceVersion: NEW,
    }]);
    await importFiscalReferenceDirectory(admin, dir);
  }

  async function scene(): Promise<{ changed: string; gone: string }> {
    await insertOld('000001', 'Antiga A SINTETICO');
    await insertOld('000002', 'Igual SINTETICO');
    await insertOld('000009', 'Só antiga sem produto SINTETICO');
    await insertOld('000010', 'Só antiga com produto SINTETICO');
    await insertOld('000011', 'Só antiga com produto apagado SINTETICO');
    await loadNew();
    const changed = await insertProduct(`B4-${tag}-1`, '000001');
    const gone = await insertProduct(`B4-${tag}-2`, '000010');
    await insertProduct(`B4-${tag}-3`, '000002');
    await insertProduct(`B4-${tag}-4`, '000011', true);
    await insertProduct(`B4-${tag}-5`, '000003');
    return { changed, gone };
  }

  const oldRows = async () => (await admin.query(
    `SELECT code, valid_from::text AS valid_from, valid_to::text AS valid_to, source FROM public.fiscal_reference_codes
      WHERE code_type = 'cclasstrib' AND source_version = $1 ORDER BY code`,
    [OLD],
  )).rows as Array<{ code: string; valid_from: string; valid_to: string | null; source: string }>;
  const descriptionOn = async (code: string, on: string) => (await repository.findValid('cclasstrib', code, on, tenantId))?.description ?? null;
  const loads = async () => (await admin.query(
    `SELECT source, source_version, file_sha256, row_count, inserted_rows, updated_rows, closed_rows FROM public.fiscal_reference_loads
      WHERE code_type = 'cclasstrib' AND source_version = $1 ORDER BY loaded_at`,
    [OLD],
  )).rows as Array<Record<string, unknown>>;

  beforeEach(async () => {
    tag = randomUUID().slice(0, 8);
    tenantId = `tenant-b4-${tag}`;
    OLD = `SINTETICO B4 antigo ${tag}`;
    NEW = `SINTETICO B4 novo ${tag}`;
    await clean();
  });

  it('sem a troca, a linha antiga (início 2027-01-01) vence a oficial a partir de 2027: é o defeito que a troca corrige', async () => {
    await scene();
    expect(await descriptionOn('000001', '2026-06-01')).toBe('Nova A SINTETICO');
    expect(await descriptionOn('000001', '2027-06-01')).toBe('Antiga A SINTETICO');
  });

  it('o ensaio mostra o que faria e desfaz tudo: nada muda no banco', async () => {
    await scene();
    const report = await supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA, dryRun: true });
    expect(report).toMatchObject({ dryRun: true, currentRows: 3, removedReplaced: 2, removedUnused: 2, keptAsHistory: 1 });
    expect(await oldRows()).toHaveLength(5);
    expect(await loads()).toEqual([]);
    expect(await descriptionOn('000001', '2027-06-01')).toBe('Antiga A SINTETICO');
  });

  it('troca: a oficial vence em qualquer data, o código que produto usa fica como história e o resto sai', async () => {
    const { changed, gone } = await scene();
    const report = await supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA });
    expect(report).toMatchObject({ dryRun: false, removedReplaced: 2, removedUnused: 2, keptAsHistory: 1, codesOnlyInPrevious: ['000009', '000010', '000011'], codesWithChangedMeaning: ['000001'] });
    // a oficial passa a valer em 2027 também
    expect(await descriptionOn('000001', '2026-06-01')).toBe('Nova A SINTETICO');
    expect(await descriptionOn('000001', '2027-06-01')).toBe('Nova A SINTETICO');
    expect(await descriptionOn('000002', '2027-06-01')).toBe('Igual SINTETICO');
    // 000010 (produto usa) continua na tabela como história: vale só no dia em que a antiga começava
    expect(await oldRows()).toEqual([{ code: '000010', valid_from: '2027-01-01', valid_to: '2027-01-01', source: `${SUPERSEDED_MARK}SINTETICO B4 fonte antiga ${tag}` }]);
    expect(await descriptionOn('000010', '2027-01-01')).toBe('Só antiga com produto SINTETICO');
    expect(await descriptionOn('000010', '2027-06-01')).toBeNull();
    expect(await descriptionOn('000009', '2027-01-01')).toBeNull();
    expect(await descriptionOn('000011', '2027-01-01')).toBeNull();
    // produtos intactos: a troca só lê o catálogo
    const items = (await admin.query('SELECT cclasstrib, deleted_at IS NOT NULL AS deleted FROM public.catalog_items WHERE tenant_id = $1 ORDER BY sku', [tenantId])).rows;
    expect(items).toEqual([
      { cclasstrib: '000001', deleted: false },
      { cclasstrib: '000010', deleted: false },
      { cclasstrib: '000002', deleted: false },
      { cclasstrib: '000011', deleted: true },
      { cclasstrib: '000003', deleted: false },
    ]);
    // relatório: só produto ativo cujo código sumiu ou mudou de significado
    expect(report.products.map((item) => [item.itemId, item.code, item.reason])).toEqual([
      [changed, '000001', 'significado_mudou'],
      [gone, '000010', 'so_na_anterior'],
    ]);
    expect(report.products[0]).toMatchObject({ tenantId, companyId: 'empresa-a', previousDescription: 'Antiga A SINTETICO', currentDescription: 'Nova A SINTETICO' });
    expect(report.products[1]).toMatchObject({ previousDescription: 'Só antiga com produto SINTETICO', currentDescription: '' });
    const tsv = renderImpactReport(report.products).split('\n');
    expect(tsv[0]).toBe('tenant_id\tcompany_id\titem_id\tsku\tnome\tcodigo\tmotivo\tdescricao_anterior\tdescricao_atual');
    expect(tsv[1]).toContain(`${changed}\tB4-${tag}-1\tProduto B4-${tag}-1 SINTETICO\t000001\tsignificado_mudou`);
    expect(tsv[2]).toContain('000010\tso_na_anterior');
  });

  it('a versão antiga fica registrada em fiscal_reference_loads, com o sha256 do arquivo e as linhas retiradas', async () => {
    await scene();
    await supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA });
    expect(await loads()).toEqual([{
      source: `SINTETICO B4 fonte antiga ${tag}`,
      source_version: OLD,
      file_sha256: OLD_SHA,
      row_count: 5,
      inserted_rows: 0,
      updated_rows: 0,
      closed_rows: 5,
    }]);
    // e a carga da versão nova também está lá (feita pelo importador)
    const current = await admin.query("SELECT row_count FROM public.fiscal_reference_loads WHERE code_type = 'cclasstrib' AND source_version = $1", [NEW]);
    expect(current.rows).toEqual([{ row_count: 3 }]);
  });

  it('rodar de novo não muda nada nem registra outra retirada', async () => {
    await scene();
    await supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA });
    const second = await supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA });
    expect(second).toMatchObject({ removedReplaced: 0, removedUnused: 0, keptAsHistory: 0, products: [] });
    expect(await loads()).toHaveLength(1);
    expect(await oldRows()).toHaveLength(1);
  });

  it('código que a carga nova sobrescreveu no mesmo início de vigência só aparece no relatório pelo diff do conversor', async () => {
    // a F2 já tinha o início 2026-01-01: a carga oficial atualiza a linha NO LUGAR e o banco perde a descrição antiga
    await insertOld('000004', 'Antiga D SINTETICO', undefined, undefined, '2026-01-01');
    await insertOld('000009', 'Só antiga sem produto SINTETICO');
    await loadNew([['000004', 'Nova D SINTETICO', '2026-01-01', '', '', '000']]);
    const itemId = await insertProduct(`B4-${tag}-6`, '000004');
    const divergences = [{ code: '000004', situacao: 'descricao_diferente', descricaoF2: 'Antiga D SINTETICO', nomeOficial: 'Nova D SINTETICO' }];
    const bySql = await supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA, dryRun: true });
    expect(bySql.products).toEqual([]);
    const withFile = await supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA, dryRun: true, divergences });
    expect(withFile.codesWithChangedMeaning).toEqual(['000004']);
    expect(withFile.products).toEqual([expect.objectContaining({
      itemId,
      code: '000004',
      reason: 'significado_mudou',
      previousDescription: 'Antiga D SINTETICO',
      currentDescription: 'Nova D SINTETICO',
    })]);
    // sem linha antiga nenhuma (tudo foi sobrescrito), só o relatório sai e nada é registrado
    await admin.query("DELETE FROM public.fiscal_reference_codes WHERE code_type = 'cclasstrib' AND code = '000009'");
    const onlyReport = await supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA, divergences });
    expect(onlyReport).toMatchObject({ removedReplaced: 0, removedUnused: 0, keptAsHistory: 0 });
    expect(onlyReport.products).toHaveLength(1);
    expect(await loads()).toEqual([]);
  });

  it('com o diff do conversor, o relatório de produtos sai igual mesmo depois da troca já aplicada', async () => {
    const { gone } = await scene();
    const divergences = [{ code: '000010', situacao: 'so_na_f2', descricaoF2: 'Só antiga com produto SINTETICO', nomeOficial: '' }];
    const first = await supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA, divergences });
    const again = await supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA, divergences });
    expect(first.products.map((item) => item.itemId)).toContain(gone);
    expect(again).toMatchObject({ removedReplaced: 0, removedUnused: 0, keptAsHistory: 0, codesOnlyInPrevious: ['000010'] });
    expect(again.products.map((item) => [item.itemId, item.reason])).toEqual([[gone, 'so_na_anterior']]);
    expect(await loads()).toHaveLength(1);
  });

  it('FIX-O2: nenhuma linha antiga achada e sha anterior nunca registrado → FISCAL_SUPERSEDE_PREVIOUS_NOT_FOUND (nunca sucesso calado)', async () => {
    await loadNew();
    // Versão antiga gravada com a MESMA source_version da nova: o filtro `source_version <> nova` não a vê.
    await insertOld('000009', 'Antiga com a mesma versão SINTETICO', `SINTETICO B4 fonte antiga ${tag}`, NEW);
    const unknownSha = createHash('sha256').update(`nunca-carregado-${tag}`).digest('hex');
    await expect(supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: unknownSha }))
      .rejects.toMatchObject({ code: 'FISCAL_SUPERSEDE_PREVIOUS_NOT_FOUND' });
    // Depois de uma troca já aplicada (o sha está em fiscal_reference_loads), rodar de novo segue sem mudar nada.
    await insertOld('000010', 'Antiga SINTETICO', `SINTETICO B4 fonte antiga ${tag}`, OLD);
    await supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: unknownSha });
    await expect(supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: unknownSha }))
      .resolves.toMatchObject({ removedReplaced: 0, removedUnused: 0, keptAsHistory: 0 });
  });

  it('lê o TSV de divergências do conversor e recusa cabeçalho ou código inesperado', () => {
    const tsv = 'codigo\tsituacao\tdescricao_f2\tnome_oficial\tvalid_from_f2\tvalid_from_oficial\tvalid_to_oficial\n000001\tdescricao_diferente\tAntiga\tNova\t2027-01-01\t2026-01-01\t\n';
    expect(parseDivergenceTsv(tsv)).toEqual([{ code: '000001', situacao: 'descricao_diferente', descricaoF2: 'Antiga', nomeOficial: 'Nova' }]);
    expect(() => parseDivergenceTsv('outro\tcabecalho\n')).toThrow(/cabeçalho/u);
    expect(() => parseDivergenceTsv(tsv.replace('000001', '1'))).toThrow(/código/u);
  });

  it('recusa trocar sem a versão nova carregada, com sha256 inválido ou com duas versões antigas misturadas', async () => {
    await insertOld('000001', 'Antiga A SINTETICO');
    await expect(supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA }))
      .rejects.toMatchObject({ code: 'FISCAL_SUPERSEDE_NEW_VERSION_MISSING' });
    expect(await oldRows()).toHaveLength(1);
    await loadNew();
    await expect(supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: 'nao-e-sha' }))
      .rejects.toBeInstanceOf(SupersedeError);
    await insertOld('000002', 'Outra versão antiga SINTETICO', `SINTETICO B4 outra fonte ${tag}`, `${OLD} segunda`);
    await expect(supersedeReferenceVersion(admin, { type: 'cclasstrib', currentSourceVersion: NEW, previousFileSha256: OLD_SHA }))
      .rejects.toMatchObject({ code: 'FISCAL_SUPERSEDE_AMBIGUOUS_PREVIOUS' });
    expect(await oldRows()).toHaveLength(1);
    expect(await loads()).toEqual([]);
  });

  it('o app (dz23_app) não executa a troca: só o migrador escreve na tabela de referência', async () => {
    const app = new Client({ connectionString: appUrl });
    await app.connect();
    try {
      await app.query('BEGIN');
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', 'empresa-a', true)", [tenantId]);
      await expect(app.query("DELETE FROM public.fiscal_reference_codes WHERE code_type = 'cclasstrib'")).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
      await app.end();
    }
  });
});
