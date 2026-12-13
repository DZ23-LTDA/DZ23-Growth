import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  FiscalReferenceImportError,
  InMemoryFiscalReferenceRepository,
  canonicalFiscalAttributes,
  importFiscalReferenceDirectory,
  readFiscalReferenceDirectory,
} from '../api/src/fiscal-reference/index.js';
import { BASE_COLUMNS, sampleF4Tables, writeFiscalDirectory } from './helpers/fiscal-reference-fixture.js';

import type { FiscalReferenceRow, FiscalReferenceSqlClient } from '../api/src/fiscal-reference/index.js';

/*
 * F4-B1: importador ampliado das tabelas fiscais. Manifesto `dz23-tabelas-fiscais/2` (o /1 continua
 * valendo), colunas opcionais `attributes` (JSON canônico, até 4 KB) e `parent_code`, tipos novos com a
 * forma própria de cada código e o registro de cada carga em fiscal_reference_loads. Todo dado aqui é
 * SINTETICO; o efeito no banco real fica em f4-tabelas-fiscais-ampliadas.integration.test.ts.
 */
const legacyFixtures = fileURLToPath(new URL('./fixtures/tabelas-fiscais/', import.meta.url));
const versioned = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dz23-f4b1-'));
  temps.push(dir);
  return dir;
}

async function errorOf(promise: Promise<unknown>): Promise<FiscalReferenceImportError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof FiscalReferenceImportError) return error;
    throw error;
  }
  throw new Error('esperava erro de importação');
}

/** Diretório /2 de uma tabela só, com as colunas pedidas, para testar uma linha de cada vez. */
async function readOne(tipo: string, row: string[], extra: string[] = [], format = 'dz23-tabelas-fiscais/2') {
  const dir = tempDir();
  writeFiscalDirectory(dir, [{ tipo, header: [...BASE_COLUMNS, ...extra], rows: [row] }], { format });
  return readFiscalReferenceDirectory(dir);
}

describe('F4-B1: manifesto /2, attributes e parent_code', () => {
  it('aceita manifesto /2 com attributes e parent_code', async () => {
    const dir = tempDir();
    writeFiscalDirectory(dir, sampleF4Tables());
    const data = await readFiscalReferenceDirectory(dir);
    expect(data.tables.map((table) => [table.type, table.rows.length])).toEqual([
      ['uf', 2], ['ibge_municipio', 3], ['cfop', 2], ['cst_ibscbs', 2], ['cclasstrib', 3],
    ]);
    const municipios = data.tables.find((table) => table.type === 'ibge_municipio')!.rows;
    expect(municipios[0]).toMatchObject({ code: '3550308', parentCode: 'SP', attributes: { capital: true } });
    expect(municipios[2]).toMatchObject({ code: '3509502', parentCode: 'SP', attributes: {} });
    const cfop = data.tables.find((table) => table.type === 'cfop')!.rows;
    expect(cfop[1]).toMatchObject({ code: '1202', parentCode: null, attributes: { abrangencia: 'interna', devolucao: true, direcao: 'entrada', remessa: false } });
    const cclasstrib = data.tables.find((table) => table.type === 'cclasstrib')!.rows;
    expect(cclasstrib.map((row) => row.parentCode)).toEqual(['000', '200', '200']);
    expect(data.tables.find((table) => table.type === 'uf')!.rows[0]).toMatchObject({ attributes: { codigo_ibge: 35, regiao: 'sudeste' } });
  });

  it('manifesto /1 continua válido', async () => {
    const legacy = await readFiscalReferenceDirectory(legacyFixtures);
    expect(legacy.tables.map((table) => [table.type, table.rows.length])).toEqual([['ncm', 50], ['cest', 50], ['nbs', 50], ['cclasstrib', 50]]);
    expect(legacy.tables[0]!.rows[0]).toMatchObject({ attributes: {}, parentCode: null });
    const full = await readFiscalReferenceDirectory(versioned);
    expect(full.tables.length).toBeGreaterThanOrEqual(4);
    // O /1 continua só com as quatro colunas e só com os quatro tipos da F2.
    const withAttributes = tempDir();
    writeFiscalDirectory(withAttributes, [{ tipo: 'ncm', header: [...BASE_COLUMNS, 'attributes'], rows: [['10063021', 'Arroz SINTETICO', '2022-04-01', '', '{}']] }], { format: 'dz23-tabelas-fiscais/1' });
    expect((await errorOf(readFiscalReferenceDirectory(withAttributes))).code).toBe('FISCAL_IMPORT_FILE_INVALID');
    const newType = tempDir();
    writeFiscalDirectory(newType, [{ tipo: 'cfop', rows: [['5102', 'Venda SINTETICO', '2000-01-01', '']] }], { format: 'dz23-tabelas-fiscais/1' });
    expect((await errorOf(readFiscalReferenceDirectory(newType))).code).toBe('FISCAL_IMPORT_MANIFEST_INVALID');
  });

  it('recusa formato de manifesto desconhecido e cabeçalho fora da ordem ou com coluna estranha', async () => {
    const unknown = tempDir();
    writeFiscalDirectory(unknown, sampleF4Tables(), { format: 'dz23-tabelas-fiscais/3' });
    expect((await errorOf(readFiscalReferenceDirectory(unknown))).code).toBe('FISCAL_IMPORT_MANIFEST_INVALID');
    for (const extra of [['parent_code', 'attributes'], ['atributos'], ['attributes', 'attributes'], ['attributes', 'parent_code', 'extra']]) {
      const dir = tempDir();
      writeFiscalDirectory(dir, [{ tipo: 'uf', header: [...BASE_COLUMNS, ...extra], rows: [['SP', 'São Paulo SINTETICO', '2000-01-01', '', ...extra.map(() => '')]] }]);
      expect((await errorOf(readFiscalReferenceDirectory(dir))).code, extra.join(',')).toBe('FISCAL_IMPORT_FILE_INVALID');
    }
  });

  it('recusa attributes que não é objeto ou passa de 4 KB', async () => {
    const bad: Array<[string, string]> = [
      ['lista', '[1,2]'],
      ['texto', '"abc"'],
      ['número', '42'],
      ['null', 'null'],
      ['JSON quebrado', '{"a":'],
      ['objeto dentro de objeto', '{"a":{"b":1}}'],
      ['valor null', '{"a":null}'],
      ['lista dentro de lista', '{"a":[[1]]}'],
      ['lista com objeto', '{"a":[{"b":1}]}'],
      ['lista longa demais', `{"a":[${Array.from({ length: 21 }, (_, index) => index).join(',')}]}`],
      ['chave com maiúscula', '{"Cod":1}'],
      ['chave com dígito', '{"cod1":1}'],
      ['chave com sublinhado nas pontas', '{"_cod":1}'],
      ['chave __proto__', '{"__proto__":1}'],
      ['chave vazia', '{"":1}'],
      ['fora da forma canônica: chaves fora de ordem', '{"b":1,"a":2}'],
      ['fora da forma canônica: espaços', '{"a": 1}'],
      ['número infinito', '{"a":1e999}'],
      ['passa de 4 KB', `{"descricao":"${'x'.repeat(4090)}"}`],
    ];
    for (const [label, cell] of bad) {
      const error = await errorOf(readOne('uf', ['SP', 'São Paulo SINTETICO', '2000-01-01', '', cell], ['attributes']));
      expect([label, error.code]).toEqual([label, 'FISCAL_IMPORT_ROW_INVALID']);
      expect(error.message, label).toMatch(/uf\.csv, linha 2.*attributes/u);
    }
    // No limite (4096 bytes do JSON canônico) passa; um byte a mais, não.
    const overhead = '{"descricao":""}'.length;
    const exact = await readOne('uf', ['SP', 'São Paulo SINTETICO', '2000-01-01', '', `{"descricao":"${'x'.repeat(4096 - overhead)}"}`], ['attributes']);
    expect(exact.tables[0]!.rows).toHaveLength(1);
    // Acento conta em bytes (UTF-8), não em caracteres: 2.049 "ã" (4.098 bytes) passam de 4 KB.
    expect((await errorOf(readOne('uf', ['SP', 'São Paulo SINTETICO', '2000-01-01', '', `{"descricao":"${'ã'.repeat(2049)}"}`], ['attributes']))).code).toBe('FISCAL_IMPORT_ROW_INVALID');
    // Célula vazia = sem atributos; tipos aceitos: texto, número, booleano e lista curta de escalares.
    const ok = await readOne('uf', ['SP', 'São Paulo SINTETICO', '2000-01-01', '', '{"a_b":[1,"x",true],"c":1.5,"d":false,"e":"txt"}'], ['attributes']);
    expect(ok.tables[0]!.rows[0]!.attributes).toEqual({ a_b: [1, 'x', true], c: 1.5, d: false, e: 'txt' });
  });

  it('canonicalFiscalAttributes gera a forma que o importador exige (chaves em ordem, sem espaços)', () => {
    expect(canonicalFiscalAttributes({ b: 1, a: [true, 'x'], c: 'ã' })).toBe('{"a":[true,"x"],"b":1,"c":"ã"}');
    expect(canonicalFiscalAttributes({})).toBe('{}');
  });

  it('recusa código fora da forma do tipo novo', async () => {
    const date = '2000-01-01';
    const bad: Array<[string, string]> = [
      ['cfop', '4102'], ['cfop', '8102'], ['cfop', '510'], ['cfop', '51022'], ['cfop', '5.102'], ['cfop', '51O2'],
      ['ibge_municipio', '355030'], ['ibge_municipio', '35503080'], ['ibge_municipio', '3550-30'],
      ['uf', 'sp'], ['uf', 'S'], ['uf', 'SPP'], ['uf', '35'], ['uf', 'S1'],
      ['lc116', '107'], ['lc116', '01.07'], ['lc116', '01070'],
      ['cst_icms', '0'], ['cst_icms', '000'], ['csosn', '10'], ['csosn', '1020'],
      ['cst_ipi', '1'], ['cst_pis_cofins', '001'], ['cst_ibscbs', '00'], ['cst_ibscbs', '0000'],
      ['ind_op', '01010'], ['ind_op', '0101010'], ['tipi', '1006302'], ['tipi', '1006.30.21'],
    ];
    for (const [tipo, code] of bad) {
      const error = await errorOf(readOne(tipo, [code, 'Descrição SINTETICO', date, '']));
      expect([tipo, code, error.code]).toEqual([tipo, code, 'FISCAL_IMPORT_ROW_INVALID']);
      expect(error.message, `${tipo} ${code}`).toMatch(new RegExp(`${tipo}\\.csv, linha 2`, 'u'));
    }
    const good: Array<[string, string]> = [
      ['cfop', '5102'], ['cfop', '1202'], ['cfop', '7949'], ['cfop', '3102'], ['cfop', '6102'], ['cfop', '2102'],
      ['ibge_municipio', '3550308'], ['uf', 'SP'], ['uf', 'DF'], ['lc116', '0107'], ['lc116', '4001'],
      ['cst_icms', '00'], ['cst_icms', '90'], ['csosn', '102'], ['csosn', '900'], ['cst_ipi', '50'], ['cst_pis_cofins', '01'],
      ['cst_ibscbs', '000'], ['cst_ibscbs', '810'], ['ind_op', '010101'], ['tipi', '10063021'],
    ];
    for (const [tipo, code] of good) {
      const data = await readOne(tipo, [code, 'Descrição SINTETICO', date, '']);
      expect([tipo, data.tables[0]!.rows[0]!.code]).toEqual([tipo, code]);
    }
  });

  it('parent_code só existe onde o tipo tem pai, na forma do pai, e o pai precisa estar na mesma carga quando ela o traz', async () => {
    // cfop não tem pai; ibge_municipio → uf; cclasstrib → cst_ibscbs.
    expect((await errorOf(readOne('cfop', ['5102', 'Venda SINTETICO', '2000-01-01', '', 'SP'], ['parent_code']))).code).toBe('FISCAL_IMPORT_ROW_INVALID');
    expect((await errorOf(readOne('ibge_municipio', ['3550308', 'São Paulo SINTETICO', '2000-01-01', '', 'sp'], ['parent_code']))).code).toBe('FISCAL_IMPORT_ROW_INVALID');
    expect((await errorOf(readOne('ibge_municipio', ['3550308', 'São Paulo SINTETICO', '2000-01-01', '', '35'], ['parent_code']))).code).toBe('FISCAL_IMPORT_ROW_INVALID');
    expect((await errorOf(readOne('cclasstrib', ['000001', 'Integral SINTETICO', '2026-01-01', '', '00'], ['parent_code']))).code).toBe('FISCAL_IMPORT_ROW_INVALID');
    // Sem a tabela do pai na carga, só a forma é conferida (a carga de outra data pode tê-la).
    const alone = await readOne('ibge_municipio', ['3550308', 'São Paulo SINTETICO', '2000-01-01', '', 'SP'], ['parent_code']);
    expect(alone.tables[0]!.rows[0]!.parentCode).toBe('SP');
    // Com a tabela do pai na mesma carga, o pai tem de existir nela.
    const dir = tempDir();
    writeFiscalDirectory(dir, [
      { tipo: 'uf', rows: [['SP', 'São Paulo SINTETICO', '2000-01-01', '']] },
      { tipo: 'ibge_municipio', header: [...BASE_COLUMNS, 'parent_code'], rows: [['3304557', 'Rio de Janeiro SINTETICO', '2000-01-01', '', 'RJ']] },
    ]);
    const error = await errorOf(readFiscalReferenceDirectory(dir));
    expect(error.code).toBe('FISCAL_IMPORT_ROW_INVALID');
    expect(error.message).toMatch(/ibge_municipio\.csv, linha 2.*RJ/u);
  });

  it('o arquivo declara cabeçalho, mas a linha com campos a mais ou a menos é recusada', async () => {
    const dir = tempDir();
    writeFiscalDirectory(dir, [{ tipo: 'uf', header: [...BASE_COLUMNS, 'attributes'], rows: [['SP', 'São Paulo SINTETICO', '2000-01-01', '']] }]);
    expect((await errorOf(readFiscalReferenceDirectory(dir))).code).toBe('FISCAL_IMPORT_ROW_INVALID');
  });

  it('mantém a conferência de hash, contagem e chave repetida do /1 também no /2', async () => {
    const dir = tempDir();
    writeFiscalDirectory(dir, sampleF4Tables());
    const manifest = JSON.parse(readFileSync(join(dir, 'manifesto.json'), 'utf8')) as { tabelas: Array<{ tipo: string; linhas: number; sha256: string }> };
    manifest.tabelas.find((table) => table.tipo === 'cfop')!.linhas = 3;
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify(manifest));
    expect((await errorOf(readFiscalReferenceDirectory(dir))).code).toBe('FISCAL_IMPORT_ROW_COUNT_MISMATCH');
    manifest.tabelas.find((table) => table.tipo === 'cfop')!.linhas = 2;
    manifest.tabelas.find((table) => table.tipo === 'cfop')!.sha256 = '0'.repeat(64);
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify(manifest));
    expect((await errorOf(readFiscalReferenceDirectory(dir))).code).toBe('FISCAL_IMPORT_CHECKSUM_MISMATCH');
    const duplicated = tempDir();
    writeFiscalDirectory(duplicated, [{ tipo: 'uf', rows: [['SP', 'São Paulo SINTETICO', '2000-01-01', ''], ['SP', 'São Paulo SINTETICO', '2000-01-01', '']] }]);
    expect((await errorOf(readFiscalReferenceDirectory(duplicated))).code).toBe('FISCAL_IMPORT_ROW_INVALID');
  });
});

type Recorded = { text: string; values: unknown[] | undefined };

function recordingClient(options: { failOnLoads?: boolean } = {}): { client: FiscalReferenceSqlClient; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const client: FiscalReferenceSqlClient = {
    async query(text, values) {
      calls.push({ text: text.replace(/\s+/gu, ' ').trim(), values });
      if (options.failOnLoads && /INSERT INTO public\.fiscal_reference_loads/u.test(text)) throw new Error('falha simulada ao gravar a carga');
      return { rows: [], rowCount: 0 };
    },
  };
  return { client, calls };
}

describe('F4-B1: cada carga grava fiscal_reference_loads', () => {
  it('cada carga grava fiscal_reference_loads', async () => {
    const dir = tempDir();
    writeFiscalDirectory(dir, sampleF4Tables());
    const data = await readFiscalReferenceDirectory(dir);
    const { client, calls } = recordingClient();
    const summary = await importFiscalReferenceDirectory(client, dir);

    const loads = calls.filter((call) => /INSERT INTO public\.fiscal_reference_loads/u.test(call.text));
    expect(loads).toHaveLength(data.tables.length);
    expect(loads.map((call) => call.values?.[0])).toEqual(['uf', 'ibge_municipio', 'cfop', 'cst_ibscbs', 'cclasstrib']);
    for (const [index, table] of data.tables.entries()) {
      const values = loads[index]!.values!;
      expect(values.slice(0, 5)).toEqual([table.type, table.source, table.sourceVersion, table.sha256, table.rows.length]);
    }
    expect(summary.tables).toHaveLength(5);
    // Mesma transação da carga dos códigos: BEGIN ... gravações ... COMMIT, e a carga só depois dos códigos da tabela.
    const texts = calls.map((call) => call.text);
    expect(texts[0]).toBe('BEGIN');
    expect(texts.at(-1)).toBe('COMMIT');
    const firstUpsert = texts.findIndex((text) => text.startsWith('INSERT INTO public.fiscal_reference_codes'));
    const firstLoad = texts.findIndex((text) => text.startsWith('INSERT INTO public.fiscal_reference_loads'));
    expect(firstUpsert).toBeGreaterThan(0);
    expect(firstLoad).toBeGreaterThan(firstUpsert);
  });

  it('grava attributes e parent_code junto com o código e só atualiza o que mudou', async () => {
    const dir = tempDir();
    writeFiscalDirectory(dir, sampleF4Tables());
    const { client, calls } = recordingClient();
    await importFiscalReferenceDirectory(client, dir);
    const upsert = calls.find((call) => call.text.startsWith('INSERT INTO public.fiscal_reference_codes') && call.values?.[0] === 'ibge_municipio')!;
    expect(upsert.text).toMatch(/attributes, parent_code/u);
    expect(upsert.text).toMatch(/IS DISTINCT FROM/u);
    expect(upsert.text).toMatch(/f\.attributes, f\.parent_code/u);
    const params = upsert.values!;
    expect(params).toContainEqual(['{"capital":true}', '{"capital":true}', '{}']);
    expect(params).toContainEqual(['SP', 'RJ', 'SP']);
  });

  it('FIX-O1: recarga /1 (ou /2 sem a coluna) não toca attributes nem parent_code existentes; /2 grava a coluna que vier', async () => {
    const upsertOf = async (directory: string) => {
      const { client, calls } = recordingClient();
      await importFiscalReferenceDirectory(client, directory);
      return calls.find((call) => call.text.startsWith('INSERT INTO public.fiscal_reference_codes'))!.text;
    };
    const setClause = (text: string) => text.slice(text.indexOf('DO UPDATE'));
    const row = ['000001', 'Tributação integral SINTETICO', '2026-01-01', ''];

    // Carga /2 com attributes e parent_code: grava os dois (inclusive no UPDATE e na comparação).
    const full = tempDir();
    writeFiscalDirectory(full, [{ tipo: 'cclasstrib', header: [...BASE_COLUMNS, 'attributes', 'parent_code'], rows: [[...row, '{"reducao_base":false}', '000']] }]);
    const fullSet = setClause(await upsertOf(full));
    expect(fullSet).toMatch(/attributes = EXCLUDED\.attributes/u);
    expect(fullSet).toMatch(/parent_code = EXCLUDED\.parent_code/u);
    expect(fullSet).toMatch(/f\.attributes, f\.parent_code/u);

    // Recarga /1 da mesma tabela: só código, descrição e vigência (e fonte); attributes e parent_code ficam como estão.
    const legacy = tempDir();
    writeFiscalDirectory(legacy, [{ tipo: 'cclasstrib', rows: [row] }], { format: 'dz23-tabelas-fiscais/1' });
    const legacySet = setClause(await upsertOf(legacy));
    expect(legacySet).toMatch(/description = EXCLUDED\.description, valid_to = EXCLUDED\.valid_to/u);
    expect(legacySet).not.toMatch(/attributes/u);
    expect(legacySet).not.toMatch(/parent_code/u);

    // /2 só com attributes: grava attributes e não toca parent_code.
    const onlyAttributes = tempDir();
    writeFiscalDirectory(onlyAttributes, [{ tipo: 'cclasstrib', header: [...BASE_COLUMNS, 'attributes'], rows: [[...row, '{}']] }]);
    const attributesSet = setClause(await upsertOf(onlyAttributes));
    expect(attributesSet).toMatch(/attributes = EXCLUDED\.attributes/u);
    expect(attributesSet).not.toMatch(/parent_code/u);

    // /2 só com parent_code: grava parent_code e não toca attributes.
    const onlyParent = tempDir();
    writeFiscalDirectory(onlyParent, [{ tipo: 'cclasstrib', header: [...BASE_COLUMNS, 'parent_code'], rows: [[...row, '000']] }]);
    const parentSet = setClause(await upsertOf(onlyParent));
    expect(parentSet).toMatch(/parent_code = EXCLUDED\.parent_code/u);
    expect(parentSet).not.toMatch(/attributes/u);

    // A leitura marca quais colunas a carga traz.
    expect((await readFiscalReferenceDirectory(legacy)).tables[0]).toMatchObject({ hasAttributes: false, hasParentCode: false });
    expect((await readFiscalReferenceDirectory(full)).tables[0]).toMatchObject({ hasAttributes: true, hasParentCode: true });
  });

  it('a falha ao gravar a carga desfaz tudo (ROLLBACK) e a carga não fica pela metade', async () => {
    const dir = tempDir();
    writeFiscalDirectory(dir, sampleF4Tables());
    const { client, calls } = recordingClient({ failOnLoads: true });
    await expect(importFiscalReferenceDirectory(client, dir)).rejects.toThrow('falha simulada');
    const texts = calls.map((call) => call.text);
    expect(texts.at(-1)).toBe('ROLLBACK');
    expect(texts).not.toContain('COMMIT');
  });

  it('diretório recusado não abre transação nem grava carga', async () => {
    const dir = tempDir();
    writeFiscalDirectory(dir, [{ tipo: 'cfop', rows: [['4102', 'Inexistente SINTETICO', '2000-01-01', '']] }]);
    const { client, calls } = recordingClient();
    await expect(importFiscalReferenceDirectory(client, dir)).rejects.toBeInstanceOf(FiscalReferenceImportError);
    expect(calls).toEqual([]);
  });
});

describe('F4-B1: leitura por data (findValid e search com `on` obrigatório)', () => {
  const rows: FiscalReferenceRow[] = [
    { type: 'cclasstrib', code: '200001', description: 'Alíquota reduzida (2026) SINTETICO', validFrom: '2026-01-01', validTo: '2026-12-31', source: 'SINTETICO', sourceVersion: 'v1', attributes: { reducao_base: true }, parentCode: '200' },
    { type: 'cclasstrib', code: '200001', description: 'Alíquota reduzida (2027) SINTETICO', validFrom: '2027-01-01', validTo: null, source: 'SINTETICO', sourceVersion: 'v2', attributes: { reducao_base: false }, parentCode: '200' },
    { type: 'cfop', code: '5102', description: 'Venda de mercadoria SINTETICO', validFrom: '2000-01-01', validTo: null, source: 'SINTETICO', sourceVersion: 'v1' },
    { type: 'cfop', code: '5405', description: 'Venda com substituição tributária SINTETICO', validFrom: '2000-01-01', validTo: '2020-12-31', source: 'SINTETICO', sourceVersion: 'v1' },
  ];
  const repository = new InMemoryFiscalReferenceRepository(rows);

  it('findValid devolve a vigência da data pedida, com atributos e pai, e nada fora da vigência', async () => {
    const in2026 = await repository.findValid('cclasstrib', '200001', '2026-06-15', 'tenant-a');
    expect(in2026).toMatchObject({ description: 'Alíquota reduzida (2026) SINTETICO', attributes: { reducao_base: true }, parentCode: '200', sourceVersion: 'v1' });
    const in2027 = await repository.findValid('cclasstrib', '200001', '2027-01-01', 'tenant-a');
    expect(in2027).toMatchObject({ description: 'Alíquota reduzida (2027) SINTETICO', attributes: { reducao_base: false } });
    expect(await repository.findValid('cclasstrib', '200001', '2025-12-31', 'tenant-a')).toBeNull();
    expect(await repository.findValid('cclasstrib', '200001', '2026-12-31', 'tenant-a')).toMatchObject({ sourceVersion: 'v1' });
    expect(await repository.findValid('cfop', '5405', '2021-01-01', 'tenant-a')).toBeNull();
    expect(await repository.findValid('cfop', '5405', '2020-12-31', 'tenant-a')).toMatchObject({ code: '5405' });
    expect(await repository.findValid('cfop', '9999', '2026-01-01', 'tenant-a')).toBeNull();
  });

  it('search(type, q, on) só traz o que vale na data e não usa o relógio', async () => {
    expect((await repository.search('cfop', 'venda', '2026-01-01', 'tenant-a')).map((entry) => entry.code)).toEqual(['5102']);
    expect((await repository.search('cfop', 'venda', '2020-06-01', 'tenant-a')).map((entry) => entry.code)).toEqual(['5102', '5405']);
    expect((await repository.search('cfop', '51', '2020-06-01', 'tenant-a')).map((entry) => entry.code)).toEqual(['5102']);
    const byText = await repository.search('cclasstrib', 'reduzida', '2027-03-01', 'tenant-a');
    expect(byText).toHaveLength(1);
    expect(byText[0]).toMatchObject({ description: 'Alíquota reduzida (2027) SINTETICO', parentCode: '200' });
  });

  it('`on` é obrigatório e precisa ser uma data AAAA-MM-DD válida', async () => {
    for (const on of ['', '2026-13-01', '2026-02-30', '01/12/2026', '2026-1-1', 'hoje']) {
      await expect(repository.findValid('cfop', '5102', on, 'tenant-a'), on).rejects.toThrow('FISCAL_REFERENCE_DATE_INVALID');
      await expect(repository.search('cfop', 'venda', on, 'tenant-a'), on).rejects.toThrow('FISCAL_REFERENCE_DATE_INVALID');
    }
    await expect(repository.findValid('cfop', '5102', undefined as unknown as string, 'tenant-a')).rejects.toThrow('FISCAL_REFERENCE_DATE_INVALID');
  });

  it('o caminho antigo da F2 (search com objeto, findByCode) continua igual', async () => {
    const legacy = await repository.search({ tenantId: 'tenant-a', type: 'cfop', codePrefix: '51', term: null, today: '2026-01-01', limit: 20 });
    expect(legacy).toEqual([{ code: '5102', description: 'Venda de mercadoria SINTETICO', validFrom: '2000-01-01', validTo: null }]);
  });
});
