import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import { InMemoryFiscalReferenceRepository, readFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import {
  CCLASSTRIB_ATTRIBUTE_KEYS,
  CCLASSTRIB_HEADERS,
  CCLASSTRIB_SOURCE,
  IND_OP_SOURCE,
  NBS_SOURCE,
  buildManifestEntry,
  convertCClassTrib,
  convertCClassTribWorkbook,
  convertIndOp,
  convertNbs,
  diffCClassTrib,
  excelSerialToIso,
  expandMerges,
  findSheet,
  gzipDeterministic,
  parseCorrelacao,
  parseCstCodes,
  readXlsx,
  renderCsv,
  renderDivergenceTsv,
  rowsToCsv,
} from '../scripts/tabelas-fiscais/converter-cclasstrib.js';
import { buildXlsx, buildZip } from './helpers/xlsx-fixture.js';

import type { ConvertedRow, SheetRow } from '../scripts/tabelas-fiscais/converter-cclasstrib.js';
import type { FiscalReferenceRow, FiscalReferenceTableFile } from '../api/src/fiscal-reference/index.js';

/*
 * F4-B4: cClassTrib oficial (IT 2025.002 v1.71), indOp (Anexo VII da NFS-e Nacional) e a correlação
 * NBS x indOp x cClassTrib (Anexo VIII), re-capturados da fonte primária pela K1 em 2026-12-10.
 *
 * Três partes: (1) o leitor de xlsx e o conversor, com planilhas SINTETICO pequenas (o que aceitam e o que
 * recusam); (2) os arquivos versionados em backend/data/tabelas-fiscais, lidos pelo próprio importador
 * (F4-B1) com um manifesto montado só para este teste; (3) o diff contra a carga da F2.
 */
const dataDir = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

const sheetOf = (...rows: string[][]): SheetRow[] => rows.map((cells, index) => ({ rowNumber: index + 1, cells }));

/** Linha do cClassTrib pelo nome oficial da coluna; o que não for dito fica com o padrão sintético. */
function cclassCells(overrides: Record<string, string> = {}): string[] {
  const defaults: Record<string, string> = {
    'CST-IBS/CBS': '000',
    'Descrição CST-IBS/CBS': 'Tributação integral SINTETICO',
    cClassTrib: '000001',
    'Nome cClassTrib': 'Situação tributada SINTETICO',
    'Descrição cClassTrib': 'Situação tributada SINTETICO',
    'Tipo de Alíquota': 'Padrão',
    pRedIBS: '0',
    pRedCBS: '0',
    dIniVig: '46023',
    dFimVig: '',
    'DataAtualização': '46296',
    indNFe: '1',
    indNFSe: '1',
  };
  const values = { ...defaults, ...overrides };
  return CCLASSTRIB_HEADERS.map((header) => values[header] ?? '');
}

const cclassSheet = (...rows: string[][]): SheetRow[] => sheetOf([...CCLASSTRIB_HEADERS], ...rows);
const csts = new Set(['000', '200', '220']);

describe('F4-B4: leitor de xlsx (planilha SINTETICO)', () => {
  it('lê textos compartilhados, textos na célula, números e células vazias, por nome de aba', () => {
    const shared = readXlsx(buildXlsx([{ name: 'cClass 2026-09-01', rows: [['Código', 'Nome & "aspas"', null, 46023], [null, 'ç']] }]));
    const inline = readXlsx(buildXlsx([{ name: 'Outra', rows: [['a', 7]], inlineStrings: true }]));
    expect(shared.sheets.map((sheet) => sheet.name)).toEqual(['cClass 2026-09-01']);
    expect(shared.sheets[0]?.rows).toEqual([
      { rowNumber: 1, cells: ['Código', 'Nome & "aspas"', '', '46023'] },
      { rowNumber: 2, cells: ['', 'ç'] },
    ]);
    expect(inline.sheets[0]?.rows[0]?.cells).toEqual(['a', '7']);
    expect(findSheet(shared, 'cClass').name).toBe('cClass 2026-09-01');
    expect(() => findSheet(shared, 'CST')).toThrow(/CST/u);
  });

  it('expande célula mesclada com o valor da primeira célula do intervalo', () => {
    const workbook = readXlsx(buildXlsx([{
      name: 'tabela geral',
      rows: [['Item', 'NBS'], ['01.01', '1.1502.10.00'], [null, '1.1502.20.00'], [null, '1.1502.90.00'], ['01.02', '1.1502.10.00']],
      merges: ['A2:A4'],
    }]));
    const rows = expandMerges(workbook.sheets[0]!);
    expect(rows.map((row) => row.cells[0])).toEqual(['Item', '01.01', '01.01', '01.01', '01.02']);
  });

  it('recusa arquivo que não é zip, entrada criptografada e entrada que descompacta além do limite', () => {
    expect(() => readXlsx(Buffer.from('isto não é um xlsx'))).toThrow(/zip/u);
    const encrypted = buildZip([{ name: 'xl/workbook.xml', data: Buffer.from('<workbook/>'), flags: 1 }]);
    expect(() => readXlsx(encrypted)).toThrow(/criptograf/u);
    const huge = buildZip([{ name: 'xl/workbook.xml', data: Buffer.alloc(70 * 1024 * 1024, 0x20) }]);
    expect(() => readXlsx(huge)).toThrow(/limite/u);
    expect(() => readXlsx(buildZip([{ name: 'outra.xml', data: Buffer.from('<a/>') }]))).toThrow(/workbook/u);
  });

  it('data do Excel: 46023 é 2026-01-01; texto ou número fora da faixa é recusado', () => {
    expect(excelSerialToIso('46023')).toBe('2026-01-01');
    expect(excelSerialToIso('46296')).toBe('2026-10-01');
    expect(() => excelSerialToIso('01/01/2026')).toThrow(/data/u);
    expect(() => excelSerialToIso('46023.5')).toThrow(/data/u);
    expect(() => excelSerialToIso('9')).toThrow(/data/u);
  });
});

describe('F4-B4: conversor do cClassTrib (fonte SINTETICO)', () => {
  it('converte código, nome, CST pai, vigência e atributos só com chaves da fonte', () => {
    const [row] = convertCClassTrib(cclassSheet(cclassCells({ 'Tipo de Alíquota': 'Padrão', pRedIBS: '60', pRedCBS: '30', indNFe: '0' })), csts);
    expect(row).toMatchObject({ code: '000001', description: 'Situação tributada SINTETICO', parentCode: '000', validFrom: '2026-01-01', validTo: '' });
    const attributes = JSON.parse(row!.attributes) as Record<string, unknown>;
    expect(attributes).toMatchObject({ tipo_de_aliquota: 'Padrão', p_red_ibs: 60, p_red_cbs: 30, ind_nfe: 0, ind_nfse: 1, data_atualizacao: '2026-10-01' });
    expect(Object.keys(attributes).every((key) => CCLASSTRIB_ATTRIBUTE_KEYS.has(key))).toBe(true);
    // forma canônica: chaves em ordem alfabética e sem espaços (a que o importador exige)
    expect(row!.attributes).toBe(`{${Object.keys(attributes).sort().map((key) => `${JSON.stringify(key)}:${JSON.stringify(attributes[key])}`).join(',')}}`);
  });

  it('coluna vazia na fonte não vira atributo; dFimVig vira valid_to; descrição longa só entra se difere do nome', () => {
    const [row] = convertCClassTrib(cclassSheet(cclassCells({ cClassTrib: '220001', 'CST-IBS/CBS': '220', dFimVig: '46023', 'Descrição cClassTrib': 'Texto completo SINTETICO do ato.' })), csts);
    const attributes = JSON.parse(row!.attributes) as Record<string, unknown>;
    expect(row).toMatchObject({ validFrom: '2026-01-01', validTo: '2026-01-01' });
    expect(attributes.descricao_c_class_trib).toBe('Texto completo SINTETICO do ato.');
    expect('ind_cte' in attributes).toBe(false);
    expect('anexo' in attributes).toBe(false);
    const [same] = convertCClassTrib(cclassSheet(cclassCells()), csts);
    expect('descricao_c_class_trib' in JSON.parse(same!.attributes)).toBe(false);
  });

  it('não leva ao atributo as colunas sem forma de chave do importador (indNF3e) nem os textos de lei', () => {
    expect(CCLASSTRIB_HEADERS).toContain('indNF3e');
    expect([...CCLASSTRIB_ATTRIBUTE_KEYS].some((key) => /\d/u.test(key))).toBe(false);
    expect([...CCLASSTRIB_ATTRIBUTE_KEYS].every((key) => /^[a-z]+(?:_[a-z]+)*$/u.test(key) && key.length <= 40)).toBe(true);
    expect(CCLASSTRIB_ATTRIBUTE_KEYS.has('lc_redacao')).toBe(false);
  });

  it('recusa cabeçalho com coluna a mais, a menos, renomeada ou fora de ordem (a lista é fechada)', () => {
    const base = [...CCLASSTRIB_HEADERS];
    const withExtra = sheetOf([...base, 'Coluna nova'], cclassCells());
    const withoutLast = sheetOf(base.slice(0, -1), cclassCells().slice(0, -1));
    const renamed = sheetOf(base.map((header) => (header === 'pRedIBS' ? 'pRedIBS2' : header)), cclassCells());
    const swapped = sheetOf([base[1]!, base[0]!, ...base.slice(2)], cclassCells());
    for (const sheet of [withExtra, withoutLast, renamed, swapped]) expect(() => convertCClassTrib(sheet, csts)).toThrow(/cabeçalho/u);
  });

  it('recusa código fora de 6 dígitos, repetido, CST pai inexistente, data inválida e fim antes do início', () => {
    expect(() => convertCClassTrib(cclassSheet(cclassCells({ cClassTrib: '00001' })), csts)).toThrow(/6 dígitos/u);
    expect(() => convertCClassTrib(cclassSheet(cclassCells(), cclassCells()), csts)).toThrow(/repetido/u);
    expect(() => convertCClassTrib(cclassSheet(cclassCells({ 'CST-IBS/CBS': '999' })), csts)).toThrow(/CST/u);
    expect(() => convertCClassTrib(cclassSheet(cclassCells({ dIniVig: 'amanhã' })), csts)).toThrow(/data/u);
    expect(() => convertCClassTrib(cclassSheet(cclassCells({ dFimVig: '45000' })), csts)).toThrow(/antes/u);
    expect(() => convertCClassTrib(cclassSheet(cclassCells({ 'Nome cClassTrib': '   ' })), csts)).toThrow(/nome/u);
    expect(() => convertCClassTrib(cclassSheet(cclassCells({ pRedIBS: 'sessenta' })), csts)).toThrow(/pRedIBS/u);
    expect(() => convertCClassTrib(sheetOf(['outra coisa']), csts)).toThrow(/cabeçalho/u);
  });

  it('um código com duas vigências devolve a descrição certa por data', () => {
    const rows = convertCClassTrib(cclassSheet(
      cclassCells({ cClassTrib: '200001', 'CST-IBS/CBS': '200', 'Nome cClassTrib': 'Redação antiga SINTETICO', 'Descrição cClassTrib': 'Redação antiga SINTETICO', dIniVig: '46023', dFimVig: '46387' }),
      cclassCells({ cClassTrib: '200001', 'CST-IBS/CBS': '200', 'Nome cClassTrib': 'Redação nova SINTETICO', 'Descrição cClassTrib': 'Redação nova SINTETICO', dIniVig: '46388' }),
    ), csts);
    expect(rows.map((row) => [row.validFrom, row.validTo])).toEqual([['2026-01-01', '2026-12-31'], ['2027-01-01', '']]);
    const repository = new InMemoryFiscalReferenceRepository(rows.map(toReference));
    const on = async (date: string) => (await repository.findValid('cclasstrib', '200001', date, 'tenant'))?.description ?? null;
    return Promise.all([on('2026-12-31'), on('2027-01-01'), on('2025-12-31')]).then(([old, current, before]) => {
      expect(old).toBe('Redação antiga SINTETICO');
      expect(current).toBe('Redação nova SINTETICO');
      expect(before).toBeNull();
    });
  });

  it('planilha completa: lê as abas cClass e CST e confere o pai pela aba CST', () => {
    const bytes = buildXlsx([
      { name: 'cClass 2026-09-01', rows: [[...CCLASSTRIB_HEADERS], cclassCells({ dIniVig: '46023' }).map((cell) => (cell === '' ? null : cell))] },
      { name: 'CST 2026-09-01', rows: [['CST-IBS/CBS', 'Descrição CST-IBS/CBS'], ['000', 'Tributação integral SINTETICO'], ['200', 'Alíquota reduzida SINTETICO']] },
    ]);
    const { rows, cstCodes } = convertCClassTribWorkbook(bytes);
    expect([...cstCodes].sort()).toEqual(['000', '200']);
    expect(rows).toHaveLength(1);
    const noCst = buildXlsx([{ name: 'cClass 2026-09-01', rows: [[...CCLASSTRIB_HEADERS]] }]);
    expect(() => convertCClassTribWorkbook(noCst)).toThrow(/CST/u);
    expect(parseCstCodes(sheetOf(['CST-IBS/CBS', 'x'], ['010', 'a'], ['011', 'b']))).toEqual(new Set(['010', '011']));
    expect(() => parseCstCodes(sheetOf(['CST-IBS/CBS', 'x'], ['01', 'a']))).toThrow(/CST/u);
  });
});

const indOpHeader = ['Código indOp', 'Tipo de operação', 'Característica do fornecimento', 'Local do fornecimento a ser identificado no DFe', 'Dispositivo Legal: LC 214/2025', 'Observação', 'indNFe', 'indNFSe', 'indNFSe Via', 'NFSeLocIncidIBS'];
const indOpRow = (code: string, over: Partial<Record<number, string>> = {}): string[] => {
  const base = [code, 'Bem Móvel Material SINTETICO', 'Presencial SINTETICO', 'Local SINTETICO', 'Art. 11, I', '', '', 'S', '', 'Estabelecimento SINTETICO'];
  return base.map((cell, index) => over[index] ?? cell);
};

describe('F4-B4: conversor do indOp - Anexo VII (fonte SINTETICO)', () => {
  it('converte código de 6 dígitos, descrição composta e atributos da fonte (vazio não vira atributo)', () => {
    const rows = convertIndOp(sheetOf(indOpHeader, indOpRow('010101'), indOpRow('010104', { 6: 'S', 7: '' }), ['', '', '', '', '', '', '', '', '', '']), '2026-01-22');
    expect(rows.map((row) => row.code)).toEqual(['010101', '010104']);
    expect(rows[0]).toMatchObject({ description: 'Bem Móvel Material SINTETICO › Presencial SINTETICO', validFrom: '2026-01-22', validTo: '', parentCode: '' });
    expect(JSON.parse(rows[0]!.attributes)).toEqual({
      dispositivo_legal: 'Art. 11, I',
      ind_nfse: 'S',
      local_do_fornecimento: 'Local SINTETICO',
      nfse_loc_incid_ibs: 'Estabelecimento SINTETICO',
      tipo_de_operacao: 'Bem Móvel Material SINTETICO',
    });
    expect(JSON.parse(rows[1]!.attributes)).toMatchObject({ ind_nfe: 'S' });
    expect('ind_nfse' in JSON.parse(rows[1]!.attributes)).toBe(false);
  });

  it('recusa código fora de 6 dígitos, repetido, descrição vazia e cabeçalho diferente', () => {
    expect(() => convertIndOp(sheetOf(indOpHeader, indOpRow('1001')), '2026-01-22')).toThrow(/6 dígitos/u);
    expect(() => convertIndOp(sheetOf(indOpHeader, indOpRow('010101'), indOpRow('010101')), '2026-01-22')).toThrow(/repetido/u);
    expect(() => convertIndOp(sheetOf(indOpHeader, indOpRow('010101', { 1: ' ', 2: '' })), '2026-01-22')).toThrow(/descrição/u);
    expect(() => convertIndOp(sheetOf([...indOpHeader.slice(1)], indOpRow('010101')), '2026-01-22')).toThrow(/cabeçalho/u);
  });
});

const viiiHeader = ['Item LC 116', 'Descrição Item', 'NBS', 'DESCRIÇÃO NBS', 'COD_ATIV_SN', 'DESCRIÇÃO ATIV_SN', 'INDOP', 'Local incidência IBS', 'cClassTrib', 'nome cClassTrib', '', ''];
const known = { indOp: new Set(['100301', '050101', '050102']), cClassTrib: new Set(['000001', '200043']) };
const nbsB = (...pairs: Array<[string, string]>): SheetRow[] => sheetOf(['CÓDIGO NBS', 'DESCRIÇÃO'], ['1', 'Seção'], ...pairs.map(([code, description]) => [code, description]));

/** Anexo VIII sintético com a forma real: item e INDOP mesclados em várias linhas de NBS, cClassTrib em extras. */
function viiiSheet() {
  const workbook = readXlsx(buildXlsx([{
    name: 'tabela geral',
    rows: [
      viiiHeader,
      ['01.01', 'Item SINTETICO', '1.1502.10.00', 'NBS A', '9', 'x', '100301', 'Domicílio', '000001', 'Nome'],
      [null, null, '1.1502.20.00', 'NBS B', null, null, null, null, null, null],
      [null, null, null, null, null, null, null, null, '200043', 'Outro'],
      ['01.07', 'Item 2 SINTETICO', '1.1502.10.00', 'NBS A', '9', 'x', '050101', 'Local', '000001', 'Nome'],
      [null, null, null, null, null, null, '050102', 'Local 2', null, null],
      ['99.01.01', 'Item sem correlação', null, null, null, null, null, null, null, null],
    ],
    merges: ['A2:A4', 'B2:B4', 'E2:E4', 'G2:G4', 'I2:I3', 'A5:A6', 'B5:B6', 'C5:C6', 'D5:D6', 'E5:E6', 'I5:I6', 'C3:C4', 'D3:D4'],
  }]));
  return expandMerges(workbook.sheets[0]!);
}

describe('F4-B4: correlação NBS x indOp x cClassTrib - Anexo VIII (fonte SINTETICO)', () => {
  it('cruza item, NBS, indOp e cClassTrib depois de expandir as mesclagens', () => {
    const correlation = parseCorrelacao(viiiSheet(), known);
    expect(correlation.byNbs.get('115021000')).toEqual(['01.01:100301:000001', '01.07:050101:000001', '01.07:050102:000001']);
    expect(correlation.byNbs.get('115022000')).toEqual(['01.01:100301:000001', '01.01:100301:200043']);
    expect(correlation.itemsWithoutCorrelation).toEqual(['99.01.01']);
  });

  it('recusa NBS, indOp ou cClassTrib que não existem nas tabelas convertidas e cabeçalho diferente', () => {
    expect(() => parseCorrelacao(viiiSheet(), { ...known, indOp: new Set(['100301']) })).toThrow(/indOp 05010/u);
    expect(() => parseCorrelacao(viiiSheet(), { ...known, cClassTrib: new Set(['000001']) })).toThrow(/cClassTrib 200043/u);
    expect(() => parseCorrelacao(sheetOf(['x']), known)).toThrow(/cabeçalho/u);
    const partial = sheetOf(viiiHeader, ['01.01', 'Item', '1.1502.10.00', 'NBS', '9', 'x', '', '', '000001', 'n']);
    expect(() => parseCorrelacao(partial, known)).toThrow(/incompleta/u);
  });

  it('a NBS guarda indOp, cClassTrib e as tuplas da correlação; NBS sem correlação fica sem atributos', () => {
    const correlation = parseCorrelacao(viiiSheet(), known);
    const rows = convertNbs(nbsB(['1.1502.10.00', 'NBS A SINTETICO'], ['1.1502.20.00', 'NBS B SINTETICO'], ['1.1503.00.00', 'NBS C SINTETICO'], ['9.9999.99.99', '']), correlation, '2026-01-22');
    expect(rows.map((row) => row.code)).toEqual(['115021000', '115022000', '115030000']);
    expect(JSON.parse(rows[0]!.attributes)).toEqual({
      c_class_trib: ['000001'],
      correlacao_anexo_viii: ['01.01:100301:000001', '01.07:050101:000001', '01.07:050102:000001'],
      ind_op: ['050101', '050102', '100301'],
    });
    expect(rows[2]!.attributes).toBe('');
    expect(rows[0]).toMatchObject({ description: 'NBS A SINTETICO', validFrom: '2026-01-22', validTo: '', parentCode: '' });
  });

  it('recusa NBS do anexo que não existe na lista, código repetido e lista maior que o limite do importador', () => {
    const correlation = parseCorrelacao(viiiSheet(), known);
    expect(() => convertNbs(nbsB(['1.1502.10.00', 'NBS A']), correlation, '2026-01-22')).toThrow(/115022000/u);
    expect(() => convertNbs(nbsB(['1.1502.10.00', 'A'], ['1.1502.10.00', 'B']), { byNbs: new Map(), itemsWithoutCorrelation: [] }, '2026-01-22')).toThrow(/repetido/u);
    const tooMany = new Map([['115021000', Array.from({ length: 21 }, (_, index) => `01.${String(index).padStart(2, '0')}:100301:000001`)]]);
    expect(() => convertNbs(nbsB(['1.1502.10.00', 'A']), { byNbs: tooMany, itemsWithoutCorrelation: [] }, '2026-01-22')).toThrow(/20/u);
  });
});

describe('F4-B4: formato do arquivo gerado e diff contra a F2', () => {
  const row = (over: Partial<ConvertedRow>): ConvertedRow => ({ code: '000001', description: 'x', validFrom: '2026-01-01', validTo: '', attributes: '', parentCode: '', ...over });

  it('o gzip é determinístico e o CSV traz attributes e parent_code na ordem do importador', () => {
    const csv = Buffer.from(rowsToCsv([row({ attributes: '{"a":1}', parentCode: '000', description: 'a;b' })], { attributes: true, parent: true }), 'utf8');
    expect(csv.toString('utf8')).toBe('code;description;valid_from;valid_to;attributes;parent_code\n000001;"a;b";2026-01-01;;"{""a"":1}";000\n');
    const a = gzipDeterministic(csv);
    expect(a.equals(gzipDeterministic(csv))).toBe(true);
    expect(a.readUInt32LE(4)).toBe(0);
    expect(gunzipSync(a).equals(csv)).toBe(true);
    expect(renderCsv(['x'], [['1']])).toBe('x\n1\n');
  });

  it('o bloco do manifesto traz fonte, versão, vigência, origem com sha256 e como foi convertido', () => {
    const packed = gzipDeterministic(Buffer.from(rowsToCsv([row({})], { attributes: true, parent: true }), 'utf8'));
    for (const meta of [CCLASSTRIB_SOURCE, IND_OP_SOURCE, NBS_SOURCE]) {
      const entry = buildManifestEntry(meta, packed);
      expect(entry).toMatchObject({ tipo: meta.tipo, arquivo: `${meta.tipo}.csv.gz`, linhas: 1, codigos_distintos: 1 });
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(entry.origem.sha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(entry.origem.url).toMatch(/^https:\/\/(www\.nfe\.fazenda\.gov\.br|www\.gov\.br)\//u);
      for (const field of ['source', 'source_version', 'vigencia', 'conversao'] as const) expect(entry[field].length).toBeGreaterThan(10);
      expect(entry.source.length).toBeLessThanOrEqual(300);
      expect(entry.source_version.length).toBeLessThanOrEqual(300);
    }
  });

  it('o diff lista, código a código, o que só existe na F2, só no oficial, o que mudou de descrição e o que é igual', () => {
    const f2 = [
      row({ code: '000001', description: 'Primeiro fornecimento', validFrom: '2027-01-01' }),
      row({ code: '000002', description: 'Igual', validFrom: '2027-01-01' }),
      row({ code: '000009', description: 'Só da F2', validFrom: '2027-01-01' }),
    ];
    const official = [
      row({ code: '000001', description: 'Situações tributadas integralmente' }),
      row({ code: '000002', description: 'Igual' }),
      row({ code: '000003', description: 'Só do oficial' }),
    ];
    const diff = diffCClassTrib(f2, official);
    expect(diff.map((item) => [item.code, item.situacao])).toEqual([
      ['000001', 'descricao_diferente'],
      ['000002', 'descricao_igual'],
      ['000003', 'so_na_oficial'],
      ['000009', 'so_na_f2'],
    ]);
    const tsv = renderDivergenceTsv(diff);
    expect(tsv.split('\n')[0]).toBe('codigo\tsituacao\tdescricao_f2\tnome_oficial\tvalid_from_f2\tvalid_from_oficial\tvalid_to_oficial');
    expect(tsv).toContain('000009\tso_na_f2\tSó da F2\t\t2027-01-01\t\t');
  });
});

function toReference(row: ConvertedRow): FiscalReferenceRow {
  return {
    type: 'cclasstrib',
    code: row.code,
    description: row.description,
    validFrom: row.validFrom,
    validTo: row.validTo === '' ? null : row.validTo,
    source: 'SINTETICO',
    sourceVersion: 'SINTETICO',
    attributes: row.attributes === '' ? {} : JSON.parse(row.attributes),
    parentCode: row.parentCode === '' ? null : row.parentCode,
  };
}

/** Diretório com o manifesto /2 dos 3 arquivos versionados (+ uma tabela de CST sintética), lido pelo importador da B1. */
async function loadVersioned(withCst = true): Promise<Record<'cclasstrib' | 'ind_op' | 'nbs', FiscalReferenceTableFile>> {
  const dir = mkdtempSync(join(tmpdir(), 'dz23-f4b4-'));
  temps.push(dir);
  const sources = { cclasstrib: CCLASSTRIB_SOURCE, ind_op: IND_OP_SOURCE, nbs: NBS_SOURCE };
  const tabelas: unknown[] = (Object.keys(sources) as Array<keyof typeof sources>).map((tipo) => {
    const bytes = readFileSync(join(dataDir, `${tipo}.csv.gz`));
    writeFileSync(join(dir, `${tipo}.csv.gz`), bytes);
    return buildManifestEntry(sources[tipo], bytes);
  });
  if (withCst) {
    const cst = Buffer.from(renderCsv(['code', 'description', 'valid_from', 'valid_to'], PARENT_CSTS.map((code) => [code, `CST ${code} SINTETICO`, '2026-01-01', ''])), 'utf8');
    writeFileSync(join(dir, 'cst_ibscbs.csv'), cst);
    tabelas.push({ tipo: 'cst_ibscbs', arquivo: 'cst_ibscbs.csv', sha256: sha256Of(cst), linhas: PARENT_CSTS.length, source: 'SINTETICO', source_version: 'SINTETICO' });
  }
  writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({ formato: 'dz23-tabelas-fiscais/2', data_referencia: '2026-12-10', tabelas }));
  const data = await readFiscalReferenceDirectory(dir);
  const byType = (tipo: string) => data.tables.find((table) => table.type === tipo)!;
  return { cclasstrib: byType('cclasstrib'), ind_op: byType('ind_op'), nbs: byType('nbs') };
}

// As 18 linhas da aba "CST 2026-09-01" da planilha oficial (a tabela do CST em si é da B2).
const PARENT_CSTS = ['000', '010', '011', '200', '220', '221', '222', '400', '410', '510', '515', '550', '620', '800', '810', '811', '820', '830'];
const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const byCode = (table: FiscalReferenceTableFile, code: string): FiscalReferenceRow | undefined => table.rows.find((candidate) => candidate.code === code);

describe('F4-B4: tabelas versionadas (fonte oficial capturada pela K1 em 2026-12-10)', () => {
  it('contagem e hash: 173 cClassTrib, 40 indOp e 917 NBS; a origem é o arquivo oficial que a K1 baixou', async () => {
    const tables = await loadVersioned();
    expect(tables.cclasstrib.rows).toHaveLength(173);
    expect(new Set(tables.cclasstrib.rows.map((candidate) => candidate.code)).size).toBe(173);
    expect(tables.ind_op.rows).toHaveLength(40);
    expect(tables.nbs.rows).toHaveLength(917);
    expect(CCLASSTRIB_SOURCE.origem.sha256).toBe('d104ce4df4d2fd8ea6329ce794d8d8ce03855f3adc1692b99f5446d87c4c71f8');
    expect(IND_OP_SOURCE.origem.sha256).toBe('95f30a44ee94adeea57fb92f3a0337b1e62fdc106f393e73894087889be9e5aa');
    expect(NBS_SOURCE.origem.sha256).toBe('e74b0be8ad204e458932efb1716225a3fb5703a84e5475ce5c4c6789d1c61b1a');
    expect(NBS_SOURCE.detalhes.correlacao_sha256).toBe('12cc80bc92687856b47e961b98cdbaa3f8cae568c099b3ef71994e73482ac7d0');
    // o arquivo gerado é o único jeito de escrever essas linhas: ler, regravar e comprimir dá os mesmos bytes
    for (const [tipo, table] of Object.entries(tables) as Array<[keyof typeof tables, FiscalReferenceTableFile]>) {
      const rows: ConvertedRow[] = table.rows.map((candidate) => ({
        code: candidate.code,
        description: candidate.description,
        validFrom: candidate.validFrom,
        validTo: candidate.validTo ?? '',
        attributes: Object.keys(candidate.attributes ?? {}).length === 0 ? '' : JSON.stringify(Object.fromEntries(Object.entries(candidate.attributes ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)))),
        parentCode: candidate.parentCode ?? '',
      }));
      const csv = gzipDeterministic(Buffer.from(rowsToCsv(rows, { attributes: true, parent: tipo === 'cclasstrib' }), 'utf8'));
      expect(sha256Of(csv)).toBe(table.sha256);
    }
  });

  it('o manifesto versionado, quando já tem o bloco do tipo (depois da junção), bate com o arquivo', () => {
    const manifest = JSON.parse(readFileSync(join(dataDir, 'manifesto.json'), 'utf8')) as { tabelas: Array<{ tipo: string; arquivo: string; sha256: string; linhas: number; source_version: string }> };
    const sources = { cclasstrib: CCLASSTRIB_SOURCE, ind_op: IND_OP_SOURCE, nbs: NBS_SOURCE };
    for (const [tipo, meta] of Object.entries(sources)) {
      const entry = manifest.tabelas.find((table) => table.tipo === tipo);
      if (entry === undefined || entry.source_version !== meta.sourceVersion) continue;
      const bytes = readFileSync(join(dataDir, entry.arquivo));
      const lines = gunzipSync(bytes).toString('utf8').split('\n').filter((line) => line !== '').length - 1;
      expect({ tipo, sha256: sha256Of(bytes), linhas: lines }).toEqual({ tipo, sha256: entry.sha256, linhas: entry.linhas });
    }
  });

  it('000001 é a descrição oficial (não a da F2) e vale desde 2026-01-01, não 2027-01-01', async () => {
    const { cclasstrib } = await loadVersioned();
    expect(byCode(cclasstrib, '000001')).toMatchObject({
      description: 'Situações tributadas integralmente pelo IBS e CBS.',
      validFrom: '2026-01-01',
      validTo: null,
      parentCode: '000',
    });
    expect(cclasstrib.rows.every((candidate) => candidate.validFrom === '2026-01-01')).toBe(true);
    // 000002 era "Arrematação em leilão público" na F2; a fonte oficial diz "Exploração de via"
    expect(byCode(cclasstrib, '000002')?.description).toBe('Exploração de via');
    // códigos que só existiam na carga da F2 não voltam
    for (const code of ['000007', '100001', '300001']) expect(byCode(cclasstrib, code)).toBeUndefined();
  });

  it('220001 a 220003 valem só em 2026-01-01 (a fonte traz dFimVig igual a dIniVig) e a consulta por data respeita', async () => {
    const { cclasstrib } = await loadVersioned();
    for (const code of ['220001', '220002', '220003']) expect(byCode(cclasstrib, code)).toMatchObject({ validFrom: '2026-01-01', validTo: '2026-01-01' });
    const repository = new InMemoryFiscalReferenceRepository(cclasstrib.rows);
    expect((await repository.findValid('cclasstrib', '220001', '2026-01-01', 'tenant'))?.code).toBe('220001');
    expect(await repository.findValid('cclasstrib', '220001', '2026-01-02', 'tenant')).toBeNull();
    expect((await repository.findValid('cclasstrib', '000001', '2027-06-30', 'tenant'))?.description).toBe('Situações tributadas integralmente pelo IBS e CBS.');
  });

  it('attributes só tem chaves da lista fechada do cabeçalho oficial e números onde a fonte tem número', async () => {
    const { cclasstrib } = await loadVersioned();
    const keys = new Set(cclasstrib.rows.flatMap((candidate) => Object.keys(candidate.attributes ?? {})));
    expect([...keys].filter((key) => !CCLASSTRIB_ATTRIBUTE_KEYS.has(key))).toEqual([]);
    expect(keys.has('p_red_ibs') && keys.has('p_red_cbs') && keys.has('ind_nfse') && keys.has('tipo_de_aliquota')).toBe(true);
    expect(byCode(cclasstrib, '011001')?.attributes).toMatchObject({ p_red_ibs: 60, p_red_cbs: 60 });
    expect(byCode(cclasstrib, '000001')?.attributes).toMatchObject({ p_red_ibs: 0, p_red_cbs: 0, ind_nfe: 1, ind_nfse: 1, data_atualizacao: '2026-10-01' });
    expect(cclasstrib.rows.every((candidate) => Object.values(candidate.attributes ?? {}).every((value) => typeof value !== 'object'))).toBe(true);
  });

  it('todo cClassTrib aponta para um dos 18 CSTs da planilha oficial e o importador confere o pai', async () => {
    const { cclasstrib } = await loadVersioned();
    expect(cclasstrib.rows.every((candidate) => PARENT_CSTS.includes(candidate.parentCode ?? ''))).toBe(true);
    // sem o CST na mesma carga o importador só confere a forma do pai (3 dígitos); com ele, confere a existência
    await expect(loadVersioned(false)).resolves.toBeDefined();
  });

  it('com a tabela de CST da B2 no diretório (depois da junção), todo pai do cClassTrib existe nela', async () => {
    const cstFile = join(dataDir, 'cst_ibscbs.csv.gz');
    if (!existsSync(cstFile)) return;
    const dir = mkdtempSync(join(tmpdir(), 'dz23-f4b4-cst-'));
    temps.push(dir);
    const cst = readFileSync(cstFile);
    const cclass = readFileSync(join(dataDir, 'cclasstrib.csv.gz'));
    writeFileSync(join(dir, 'cst_ibscbs.csv.gz'), cst);
    writeFileSync(join(dir, 'cclasstrib.csv.gz'), cclass);
    const tabelas = [
      { tipo: 'cst_ibscbs', arquivo: 'cst_ibscbs.csv.gz', sha256: sha256Of(cst), linhas: gunzipSync(cst).toString('utf8').split('\n').filter(Boolean).length - 1, source: 'B2 (conferência cruzada)', source_version: 'B2' },
      buildManifestEntry(CCLASSTRIB_SOURCE, cclass),
    ];
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({ formato: 'dz23-tabelas-fiscais/2', data_referencia: '2026-12-10', tabelas }));
    // o importador recusa o diretório inteiro se algum parent_code não existir na tabela de CST da mesma carga
    const data = await readFiscalReferenceDirectory(dir);
    const cstCodes = new Set(data.tables.find((table) => table.type === 'cst_ibscbs')?.rows.map((row) => row.code));
    expect(data.tables.find((table) => table.type === 'cclasstrib')?.rows.every((row) => cstCodes.has(row.parentCode ?? ''))).toBe(true);
    expect([...cstCodes].sort()).toEqual(PARENT_CSTS);
  });

  it('indOp: 40 códigos do Anexo VII v1.03.00 (não o Anexo C do clone), com os campos do anexo', async () => {
    const { ind_op: indOp } = await loadVersioned();
    expect(byCode(indOp, '010101')).toMatchObject({
      description: 'Bem Móvel Material › Presencial, com retirada no estabelecimento do fornecedor',
      validFrom: '2026-01-22',
      attributes: { ind_nfse: 'S', nfse_loc_incid_ibs: 'Estabelecimento do Prestador/Fornecedor', dispositivo_legal: 'Art. 11, I' },
    });
    expect(byCode(indOp, '100301')?.attributes).toMatchObject({ ind_nfse: 'S' });
    expect(byCode(indOp, '080101')?.attributes).toMatchObject({ ind_nfse_via: 'S' });
    expect(IND_OP_SOURCE.origem.arquivo_original).toBe('anexovii-indop_ibscbs_v1-03-00-nt009.xlsx');
    expect(indOp.rows.every((candidate) => /^\d{6}$/u.test(candidate.code))).toBe(true);
  });

  it('NBS: mesmas 917 da F2 (valid_from 2026-01-22) e a correlação NBS → indOp existe para uma NBS de exemplo do anexo', async () => {
    const { nbs, ind_op: indOp, cclasstrib } = await loadVersioned();
    expect(nbs.rows.every((candidate) => candidate.validFrom === '2026-01-22' && candidate.validTo === null)).toBe(true);
    expect(byCode(nbs, '101011100')?.description).toBe('Serviços de construção de edificações residenciais de um e dois pavimentos');
    // 1.1502.10.00 (desenvolvimento de programas): itens 01.01, 01.02, 01.04 e 01.07 da LC 116, indOp 100301, cClassTrib 000001
    const example = byCode(nbs, '115021000');
    expect(example?.attributes).toEqual({
      c_class_trib: ['000001'],
      correlacao_anexo_viii: ['01.01:100301:000001', '01.02:100301:000001', '01.04:100301:000001', '01.07:100301:000001'],
      ind_op: ['100301'],
    });
    const indOpCodes = new Set(indOp.rows.map((candidate) => candidate.code));
    const cclassCodes = new Set(cclasstrib.rows.map((candidate) => candidate.code));
    const withCorrelation = nbs.rows.filter((candidate) => Object.keys(candidate.attributes ?? {}).length > 0);
    expect(withCorrelation).toHaveLength(731);
    for (const candidate of withCorrelation) {
      const attributes = candidate.attributes as { ind_op: string[]; c_class_trib: string[]; correlacao_anexo_viii: string[] };
      expect(attributes.ind_op.every((code) => indOpCodes.has(code))).toBe(true);
      expect(attributes.c_class_trib.every((code) => cclassCodes.has(code))).toBe(true);
      expect(attributes.correlacao_anexo_viii.length).toBeLessThanOrEqual(20);
    }
    expect(nbs.rows.length - withCorrelation.length).toBe(186);
  });
});
