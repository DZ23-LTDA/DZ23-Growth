import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import { readFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { normalizeFiscalCode } from '../shared/src/fiscal-codes.js';
import {
  IBGE_SOURCES,
  buildManifestEntry,
  convertIbgeEstados,
  convertIbgeMunicipios,
  gzipDeterministic,
  ibgeCheckDigitIsValid,
  ibgeCodesOutsideCheckDigit,
  renderCsv,
  sha256Hex,
} from '../scripts/tabelas-fiscais/converter-ibge.js';
import { LC116_SOURCES, convertLc116 } from '../scripts/tabelas-fiscais/converter-lc116.js';

import type { FiscalReferenceRow, FiscalReferenceTableFile } from '../api/src/fiscal-reference/index.js';

/*
 * F4-B3: municípios IBGE, UF e lista de serviços da LC 116.
 *
 * Duas partes: (1) o conversor, com fontes SINTETICO pequenas (o que ele aceita e o que recusa); (2) os
 * arquivos versionados em backend/data/tabelas-fiscais, lidos pelo próprio importador (F4-B1) com um
 * manifesto montado só para este teste. As contagens vêm das fontes oficiais baixadas pela K1 em
 * 2026-12-10 (IBGE: 5.571 municípios e 27 UFs; Portal NF-e: 200 itens da lista de serviços).
 */
const dataDir = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

const region = { id: 3, sigla: 'SE', nome: 'Sudeste' };
const ufFonte = (id: number, sigla: string, nome: string) => ({ id, sigla, nome, regiao: region });
const estadosSinteticos = [ufFonte(35, 'SP', 'São Paulo SINTETICO'), ufFonte(33, 'RJ', 'Rio de Janeiro SINTETICO')];
const ufsConvertidas = () => convertIbgeEstados(estadosSinteticos);

function municipioFonte(id: number, nome: string, uf: ReturnType<typeof ufFonte>, via: 'micro' | 'imediata' = 'micro') {
  return {
    id,
    nome,
    microrregiao: via === 'micro' ? { id: 1, nome: 'x', mesorregiao: { id: 1, nome: 'y', UF: uf } } : null,
    'regiao-imediata': { id: 1, nome: 'x', 'regiao-intermediaria': { id: 1, nome: 'y', UF: uf } },
  };
}

describe('F4-B3: conversor IBGE (fonte SINTETICO)', () => {
  it('converte UF: sigla é o código, código IBGE e região ficam nos atributos', () => {
    const [sp, rj] = [...ufsConvertidas()].sort((a, b) => b.code.localeCompare(a.code));
    expect(sp).toMatchObject({ code: 'SP', description: 'São Paulo SINTETICO', attributes: '{"codigo_ibge":35,"regiao":"Sudeste"}' });
    expect(rj?.code).toBe('RJ');
  });

  it('converte município com UF pai e prefixo do código igual ao código IBGE da UF', () => {
    const rows = convertIbgeMunicipios([municipioFonte(3550308, 'São Paulo SINTETICO', estadosSinteticos[0]!)], ufsConvertidas());
    expect(rows).toEqual([expect.objectContaining({ code: '3550308', description: 'São Paulo SINTETICO', parentCode: 'SP', attributes: '{"uf":"SP"}' })]);
  });

  it('usa a região imediata quando a microrregião vem nula (caso real de Boa Esperança do Norte)', () => {
    const rows = convertIbgeMunicipios([municipioFonte(3550308, 'Sem Micro SINTETICO', estadosSinteticos[0]!, 'imediata')], ufsConvertidas());
    expect(rows[0]?.parentCode).toBe('SP');
  });

  it('recusa município cuja UF não existe na tabela de UF', () => {
    const sc = ufFonte(42, 'SC', 'Santa Catarina SINTETICO');
    expect(() => convertIbgeMunicipios([municipioFonte(4205407, 'Florianopolis SINTETICO', sc)], ufsConvertidas())).toThrow(/UF SC/u);
  });

  it('recusa código de município que não começa pelo código IBGE da UF', () => {
    expect(() => convertIbgeMunicipios([municipioFonte(3304557, 'Fora da UF SINTETICO', estadosSinteticos[0]!)], ufsConvertidas())).toThrow(/prefixo/u);
  });

  it('mantém e relata o código oficial com dígito verificador fora do algoritmo (não corrige à mão)', () => {
    const rows = convertIbgeMunicipios([municipioFonte(3550309, 'DV fora do algoritmo SINTETICO', estadosSinteticos[0]!)], ufsConvertidas());
    expect(rows.map((row) => row.code)).toEqual(['3550309']);
    expect(ibgeCodesOutsideCheckDigit(rows)).toEqual(['3550309']);
  });

  it('recusa código com 6 dígitos ou repetido', () => {
    const sp = estadosSinteticos[0]!;
    expect(() => convertIbgeMunicipios([municipioFonte(355030, 'Seis SINTETICO', sp)], ufsConvertidas())).toThrow(/7 dígitos/u);
    const repetido = municipioFonte(3550308, 'Repetido SINTETICO', sp);
    expect(() => convertIbgeMunicipios([repetido, repetido], ufsConvertidas())).toThrow(/repetido/u);
  });

  it('recusa município cuja microrregião e região imediata apontam UFs diferentes', () => {
    const divergente = { ...municipioFonte(3550308, 'Divergente SINTETICO', estadosSinteticos[0]!), 'regiao-imediata': { id: 1, nome: 'x', 'regiao-intermediaria': { id: 1, nome: 'y', UF: estadosSinteticos[1]! } } };
    expect(() => convertIbgeMunicipios([divergente], ufsConvertidas())).toThrow(/divergente/u);
  });

  it('recusa fonte que não é lista, nome vazio e UF repetida', () => {
    expect(() => convertIbgeMunicipios({ id: 1 }, ufsConvertidas())).toThrow(/lista/u);
    expect(() => convertIbgeMunicipios([municipioFonte(3550308, '  ', estadosSinteticos[0]!)], ufsConvertidas())).toThrow(/nome/u);
    expect(() => convertIbgeEstados([estadosSinteticos[0], estadosSinteticos[0]])).toThrow(/repetid/u);
  });

  it('confere o dígito verificador do código IBGE (algoritmo oficial de pesos 1 e 2)', () => {
    expect(ibgeCheckDigitIsValid('3550308')).toBe(true);
    expect(ibgeCheckDigitIsValid('5300108')).toBe(true);
    expect(ibgeCheckDigitIsValid('3550300')).toBe(false);
    expect(ibgeCheckDigitIsValid('35503')).toBe(false);
  });
});

describe('F4-B3: conversor da lista de serviços da LC 116 (fonte SINTETICO)', () => {
  const header = [{ rowNumber: 1, cells: ['Tabela de Códigos SINTETICO'] }, { rowNumber: 2, cells: ['cListServ', 'Descrição'] }];
  const sheet = (...items: Array<[string, string]>) => [
    ...header,
    ...items.map(([code, description], index) => ({ rowNumber: index + 3, cells: [code, description] })),
  ];

  it('converte NN.NN em 4 dígitos, limpa espaços e espaço não separável da descrição', () => {
    const rows = convertLc116(sheet(['01.07 ', ' Suporte técnico  em   informática.  '], ['17.19', 'Contabilidade SINTETICO.']));
    expect(rows).toEqual([
      expect.objectContaining({ code: '0107', description: 'Suporte técnico em informática.' }),
      expect.objectContaining({ code: '1719', description: 'Contabilidade SINTETICO.' }),
    ]);
  });

  it('recusa código fora de NN.NN, repetido, descrição vazia e planilha sem o cabeçalho esperado', () => {
    expect(() => convertLc116(sheet(['1.07', 'x']))).toThrow(/NN\.NN/u);
    expect(() => convertLc116(sheet(['01.07', 'a'], ['01.07', 'b']))).toThrow(/repetido/u);
    expect(() => convertLc116(sheet(['01.07', '   ']))).toThrow(/descrição/u);
    expect(() => convertLc116([{ rowNumber: 1, cells: ['outra coisa'] }])).toThrow(/cabeçalho/u);
  });
});

describe('F4-B3: formato do arquivo gerado', () => {
  it('o gzip é determinístico: o mesmo CSV gera sempre os mesmos bytes (sem data no cabeçalho)', () => {
    const csv = Buffer.from(renderCsv(['code', 'description', 'valid_from', 'valid_to'], [['0107', 'Suporte; "técnico"', '2003-07-31', '']]), 'utf8');
    const a = gzipDeterministic(csv);
    const b = gzipDeterministic(csv);
    expect(a.equals(b)).toBe(true);
    expect(a.readUInt32LE(4)).toBe(0);
    expect(gunzipSync(a).equals(csv)).toBe(true);
    expect(csv.toString('utf8')).toBe('code;description;valid_from;valid_to\n0107;"Suporte; ""técnico""";2003-07-31;\n');
  });

  it('o bloco do manifesto traz fonte, versão, vigência, origem com sha256 e como foi convertido', () => {
    const csvGz = gzipDeterministic(Buffer.from(renderCsv(['code', 'description', 'valid_from', 'valid_to'], [['0107', 'x', '2003-07-31', '']]), 'utf8'));
    const entry = buildManifestEntry('lc116', csvGz, LC116_SOURCES.lc116);
    expect(entry).toMatchObject({ tipo: 'lc116', arquivo: 'lc116.csv.gz', linhas: 1, codigos_distintos: 1 });
    expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(entry.origem.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(entry.origem.url).toMatch(/^https:\/\//u);
    for (const field of ['source', 'source_version', 'vigencia', 'conversao'] as const) expect(entry[field].length).toBeGreaterThan(10);
    expect(entry.source.length).toBeLessThanOrEqual(300);
    expect(entry.source_version.length).toBeLessThanOrEqual(300);
  });
});

/** Diretório com o manifesto /2 só dos 3 arquivos versionados, para o importador da F4-B1 ler e conferir. */
async function loadVersioned(): Promise<Record<'uf' | 'ibge_municipio' | 'lc116', FiscalReferenceTableFile>> {
  const dir = mkdtempSync(join(tmpdir(), 'dz23-f4b3-'));
  temps.push(dir);
  const sources = { ibge_municipio: IBGE_SOURCES.ibge_municipio, uf: IBGE_SOURCES.uf, lc116: LC116_SOURCES.lc116 };
  const tabelas = (Object.keys(sources) as Array<keyof typeof sources>).map((tipo) => {
    const bytes = readFileSync(join(dataDir, `${tipo}.csv.gz`));
    writeFileSync(join(dir, `${tipo}.csv.gz`), bytes);
    return buildManifestEntry(tipo, bytes, sources[tipo]);
  });
  writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({ formato: 'dz23-tabelas-fiscais/2', data_referencia: '2026-12-10', tabelas }));
  const data = await readFiscalReferenceDirectory(dir);
  const byType = (tipo: string) => data.tables.find((table) => table.type === tipo)!;
  return { uf: byType('uf'), ibge_municipio: byType('ibge_municipio'), lc116: byType('lc116') };
}

const byCode = (table: FiscalReferenceTableFile, code: string): FiscalReferenceRow | undefined => table.rows.find((row) => row.code === code);

describe('F4-B3: tabelas versionadas (fonte oficial de 2026-12-10)', () => {
  it('a contagem é a da fonte oficial na data: 5.571 municípios, 27 UFs e 200 itens da LC 116', async () => {
    const tables = await loadVersioned();
    expect(tables.ibge_municipio.rows).toHaveLength(5571);
    expect(new Set(tables.ibge_municipio.rows.map((row) => row.code)).size).toBe(5571);
    expect(tables.uf.rows).toHaveLength(27);
    expect(tables.lc116.rows).toHaveLength(200);
  });

  it('3550308 é São Paulo/SP e 5300108 é Brasília/DF', async () => {
    const { ibge_municipio: municipios } = await loadVersioned();
    expect(byCode(municipios, '3550308')).toMatchObject({ description: 'São Paulo', parentCode: 'SP', attributes: { uf: 'SP' } });
    expect(byCode(municipios, '5300108')).toMatchObject({ description: 'Brasília', parentCode: 'DF', attributes: { uf: 'DF' } });
  });

  it('cada município aponta para uma UF existente e o código começa pelo código IBGE dessa UF', async () => {
    const { ibge_municipio: municipios, uf } = await loadVersioned();
    const ufCodes = new Map(uf.rows.map((row) => [row.code, row.attributes?.codigo_ibge]));
    for (const row of municipios.rows) {
      expect(ufCodes.has(row.parentCode ?? '')).toBe(true);
      expect(row.code.slice(0, 2)).toBe(String(ufCodes.get(row.parentCode ?? '')));
      expect(row.attributes).toEqual({ uf: row.parentCode });
    }
  });

  it('todo código tem a forma de 7 dígitos; só 9 códigos oficiais fogem do dígito verificador e ficam como publicados', async () => {
    const { ibge_municipio: municipios } = await loadVersioned();
    expect(municipios.rows.filter((row) => normalizeFiscalCode('ibge_municipio', row.code) !== row.code)).toEqual([]);
    expect(ibgeCodesOutsideCheckDigit(municipios.rows)).toEqual([
      '2201919', '2201988', '2202251', '2611533', '3117836', '3152131', '4305871', '5203939', '5203962',
    ]);
    expect(IBGE_SOURCES.ibge_municipio.detalhes.codigos_fora_do_algoritmo_do_dv.split(',')).toHaveLength(9);
  });

  it('as 27 UFs têm sigla, nome e código IBGE de 2 dígitos (SP = 35, DF = 53)', async () => {
    const { uf } = await loadVersioned();
    expect(byCode(uf, 'SP')).toMatchObject({ description: 'São Paulo', attributes: { codigo_ibge: 35, regiao: 'Sudeste' } });
    expect(byCode(uf, 'DF')?.attributes?.codigo_ibge).toBe(53);
    expect(uf.rows.every((row) => /^[A-Z]{2}$/u.test(row.code) && Number.isInteger(row.attributes?.codigo_ibge))).toBe(true);
    expect(new Set(uf.rows.map((row) => row.attributes?.codigo_ibge)).size).toBe(27);
  });

  it('a lista da LC 116 tem 01.07 (suporte técnico em informática) e todo item na forma NN.NN', async () => {
    const { lc116 } = await loadVersioned();
    expect(normalizeFiscalCode('lc116', '01.07')).toBe('0107');
    expect(byCode(lc116, '0107')?.description).toMatch(/^Suporte técnico em informática/u);
    expect(lc116.rows.every((row) => /^\d{4}$/u.test(row.code) && row.description.trim() === row.description)).toBe(true);
    expect(byCode(lc116, '0109')).toBeDefined();
  });

  it('a LC 116 não traz correlação com NBS no atributo: ela vive na B4 (Anexo VIII, listas maiores que o limite)', async () => {
    const { lc116 } = await loadVersioned();
    expect(lc116.rows.every((row) => Object.keys(row.attributes ?? {}).length === 0)).toBe(true);
  });

  it('as vigências são o piso documentado, sem fim, e as fontes são as oficiais', async () => {
    const tables = await loadVersioned();
    expect(tables.ibge_municipio.rows.every((row) => row.validFrom === IBGE_SOURCES.ibge_municipio.validFrom && row.validTo === null)).toBe(true);
    expect(tables.uf.rows.every((row) => row.validFrom === IBGE_SOURCES.uf.validFrom && row.validTo === null)).toBe(true);
    expect(tables.lc116.rows.every((row) => row.validFrom === LC116_SOURCES.lc116.validFrom && row.validTo === null)).toBe(true);
    expect(tables.ibge_municipio.source).toMatch(/IBGE/u);
    expect(tables.lc116.source).toMatch(/Lei Complementar nº 116/u);
  });

  it('se o manifesto versionado já tem o bloco do tipo (depois da junção), ele bate com o arquivo', () => {
    const manifest = JSON.parse(readFileSync(join(dataDir, 'manifesto.json'), 'utf8')) as { tabelas: Array<{ tipo: string; arquivo: string; sha256: string; linhas: number }> };
    for (const tipo of ['ibge_municipio', 'uf', 'lc116']) {
      const entry = manifest.tabelas.find((table) => table.tipo === tipo);
      if (entry === undefined) continue;
      const bytes = readFileSync(join(dataDir, entry.arquivo));
      const csv = gunzipSync(bytes).toString('utf8').trimEnd().split('\n');
      expect({ tipo, sha256: sha256Hex(bytes), linhas: csv.length - 1 }).toEqual({ tipo, sha256: entry.sha256, linhas: entry.linhas });
    }
  });
});
