import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { FISCAL_CODE_PATTERNS, normalizeFiscalCode } from '../shared/src/fiscal-codes.js';
import { isBacenCountryCode } from '../shared/src/pais-bacen.js';
import { sha256Hex } from '../scripts/tabelas-fiscais/converter-ibge.js';
import { CODES_OUTSIDE_CHECK_DIGIT, PAISES_BACEN_SOURCES, convertPaisesBacen, odsSheetRows, paisesBacenRowsFromOds } from '../scripts/tabelas-fiscais/converter-paises-bacen.js';

/*
 * F4 (tradutor, ONB-T16): tabela `pais_bacen` (código de país do Banco Central, cPais da NF-e) — Tabela de Países da
 * NT 2018.003 v1.01 (Portal Nacional da NF-e), aba cPais_2. O DV módulo 11 do MOC 7.0 (8.3) não vale para 13 códigos da
 * tabela (a lista de exceções do MOC está desatualizada): o código é validado pela forma (4 dígitos) e pela tabela.
 */
const ORIGINAL = `D:/IA-Workspace/DZ23/referencia/tabelas-fiscais/originais/paises-bacen/${PAISES_BACEN_SOURCES.pais_bacen.origem.arquivo_original}`;
const data = new URL('../data/tabelas-fiscais/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifesto.json', data), 'utf8')) as { tabelas: Array<Record<string, unknown>> };

function csvFields(line: string): string[] {
  return [...line.matchAll(/(?:^|;)("(?:[^"]|"")*"|[^;]*)/gu)].map((match) => {
    const value = match[1]!;
    return value.startsWith('"') ? value.slice(1, -1).replace(/""/gu, '"') : value;
  });
}

const versioned = () => gunzipSync(readFileSync(new URL('pais_bacen.csv.gz', data))).toString('utf8').split('\n').filter((line) => line !== '').map(csvFields);
const byCode = () => new Map(versioned().slice(1).map((row) => [row[0]!, row]));

describe('tabela pais_bacen versionada', () => {
  it('261 códigos de 4 dígitos, o manifesto com o sha256 do arquivo e o original conferido', () => {
    const [header, ...rows] = versioned();
    expect(header).toEqual(['code', 'description', 'valid_from', 'valid_to', 'attributes']);
    expect(rows).toHaveLength(261);
    for (const row of rows) expect(row[0]).toMatch(new RegExp(FISCAL_CODE_PATTERNS.pais_bacen, 'u'));
    const entry = manifest.tabelas.find((table) => table.tipo === 'pais_bacen')!;
    expect(entry).toMatchObject({ arquivo: 'pais_bacen.csv.gz', linhas: 261, codigos_distintos: 261, sha256: sha256Hex(readFileSync(new URL('pais_bacen.csv.gz', data))) });
    expect(entry.origem).toMatchObject({ sha256: '76386b536812e13baf5f09f49c057e78650be387a96c576377c3998f39358a9f' });
  });

  it('amostras: Brasil, Afeganistão (zero à esquerda), Estados Unidos, troca de nome e país excluído (fim exclusivo)', () => {
    const rows = byCode();
    expect(rows.get('1058')).toEqual(['1058', 'BRASIL', '2006-01-01', '', '']);
    expect(rows.get('0132')).toEqual(['0132', 'AFEGANISTAO', '2006-01-01', '', '']);
    expect(rows.get('2496')?.[1]).toMatch(/^ESTADOS UNIDOS/u);
    expect(rows.get('1988')).toEqual(['1988', 'KUWAIT', '2006-01-01', '', '{"nome_anterior":"COVEITE","situacao":"APENAS ALTERAÇÃO DE NOME"}']);
    expect(rows.get('0477')).toEqual(['0477', 'ANTILHAS HOLANDESAS', '2006-01-01', '2018-06-01', '{"situacao":"EXCLUÍDO"}']);
  });

  it.skipIf(!existsSync(ORIGINAL))('a conversão do ODS oficial dá exatamente o arquivo versionado', () => {
    const rows = convertPaisesBacen(paisesBacenRowsFromOds(readFileSync(ORIGINAL)));
    expect(rows.map((row) => [row.code, row.description, row.validFrom, row.validTo, row.attributes])).toEqual(versioned().slice(1));
  });

  it('a conversão para com código repetido que não é só troca de nome ou com códigos fora do DV diferentes dos conhecidos', () => {
    const header = ['cPais', 'Nome País', 'SITUAÇÃO', 'Data Início', 'Data Fim'];
    expect(() => convertPaisesBacen([header, ['1058', 'BRASIL', '', '2006-01-01', ''], ['1059', 'X', '', '2006-01-01', '']])).toThrow(/dígito verificador/u);
    expect(() => convertPaisesBacen([header, ['1058', 'BRASIL', '', '2006-01-01', ''], ['1058', 'BRAZIL', '', '2006-01-01', '']])).toThrow(/repetido/u);
  });
});

/*
 * FIX-CI-O12 (CodeQL js/incomplete-multi-character-sanitization): o texto da célula sai dos nós de texto do ODS, não de um
 * "apaga tudo entre < e >" (que deixa sobrar marcação montada de pedaços). Marcação que sobra no texto decodificado — por
 * entidade (&lt;) ou tag malformada — é arquivo corrompido ou adulterado: a conversão para, nada é gravado.
 */
describe('leitura das células do ODS (content.xml)', () => {
  const sheet = (cells: string) => `<office:spreadsheet><table:table table:name="cPais_2"><table:table-row>${cells}</table:table-row></table:table></office:spreadsheet>`;
  const cell = (inner: string) => `<table:table-cell office:value-type="string">${inner}</table:table-cell>`;

  it('texto vem dos nós de texto: spans juntados, <text:s/> vira espaço e entidades decodificadas', () => {
    expect(odsSheetRows(sheet(cell('<text:p>BRA<text:span text:style-name="T1">SIL</text:span></text:p>')
      + cell('<text:p>COSTA<text:s/>RICA</text:p>') + cell('<text:p>TRINIDAD &amp; TOBAGO</text:p>')), 'cPais_2'))
      .toEqual([['BRASIL', 'COSTA RICA', 'TRINIDAD & TOBAGO']]);
  });

  it('marcação que sobra no texto (entidade ou tag malformada montada de pedaços) → a conversão para', () => {
    expect(() => odsSheetRows(sheet(cell('<text:p>&lt;script&gt;alert(1)&lt;/script&gt;</text:p>')), 'cPais_2')).toThrow(/marcação/u);
    expect(() => odsSheetRows(sheet(cell('<text:p><<text:span>script>alert(1)</text:p>')), 'cPais_2')).toThrow(/marcação/u);
    expect(() => odsSheetRows(sheet(cell('<text:p>BRA<scr<text:span/>ipt>SIL</text:p>')), 'cPais_2')).toThrow(/marcação/u);
  });
});

describe('forma do código BACEN', () => {
  it('4 dígitos (a existência é da tabela); os 13 códigos fora do DV estão na tabela versionada', () => {
    expect(isBacenCountryCode('1058')).toBe(true);
    expect(isBacenCountryCode('0132')).toBe(true);
    expect(isBacenCountryCode('132')).toBe(false);
    expect(isBacenCountryCode('BR')).toBe(false);
    const rows = byCode();
    for (const code of CODES_OUTSIDE_CHECK_DIGIT) expect(rows.has(code), code).toBe(true);
    expect(normalizeFiscalCode('pais_bacen', '1058')).toBe('1058');
    expect(normalizeFiscalCode('pais_bacen', '105')).toBeNull();
  });
});
