import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { decodeSpreadsheetText, parseCsv } from '../api/src/imports/parsers/csv.js';
import { parseSpreadsheet } from '../api/src/imports/parsers/index.js';
import { parseXlsx } from '../api/src/imports/parsers/xlsx.js';
import { IMPORT_LIMITS, ImportError } from '../api/src/imports/import.types.js';
import { buildXlsx, zip } from './helpers/xlsx-builder.js';

/*
 * F2-E1: leitura de planilha enviada pelo usuário (dado NÃO confiável): CSV com `;` ou `,`, em
 * UTF-8 ou Windows-1252; XLSX só a 1ª aba, lido com teto de descompressão (50 MB), fórmula vira
 * texto e é marcada (nunca é calculada), macro e DOCTYPE são recusados. Sem dependência nova:
 * ZIP pelo `node:zlib` com limite de saída.
 */
const fixture = (name: string) => readFileSync(new URL(`./fixtures/imports/${name}`, import.meta.url));

function expectImportError(work: () => unknown, code: string): ImportError {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(ImportError);
    expect((error as ImportError).code).toBe(code);
    return error as ImportError;
  }
  throw new Error(`esperava ${code}`);
}

describe('F2-E1: CSV', () => {
  it('Windows-1252 com ";" lê "João" certo e detecta a codificação e o separador', () => {
    const decoded = decodeSpreadsheetText(fixture('windows-1252.csv'));
    expect(decoded.encoding).toBe('windows-1252');
    const sheet = parseCsv(decoded.text);
    expect(sheet.delimiter).toBe(';');
    expect(sheet.rows[0]!.cells).toEqual(['Nome', 'CPF', 'E-mail', 'Cidade']);
    expect(sheet.rows[1]!.cells[0]).toBe('João da Silva Sintético');
    expect(sheet.rows[1]!.cells[3]).toBe('São José');
    expect(sheet.rows.map((row) => row.rowNumber)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('UTF-8 com BOM, aspas, aspas dobradas e quebra de linha dentro da célula', () => {
    const decoded = decodeSpreadsheetText(fixture('clientes-dz23.csv'));
    expect(decoded.encoding).toBe('utf-8');
    const sheet = parseCsv(decoded.text);
    expect(sheet.rows[0]!.cells[0]).toBe('Nome');
    expect(sheet.rows[0]!.cells[4]).toBe('Inscrição estadual');
    expect(sheet.rows[3]!.cells[0]).toBe('Pedro "Pé" Sintético');
    expect(sheet.rows[3]!.cells[16]).toMatch(/^Linha 1\r?\nLinha 2$/u);
    expect(sheet.rows).toHaveLength(4);
  });

  it('separador "," detectado; linha vazia é ignorada mas a numeração segue a da planilha', () => {
    const sheet = parseCsv('Nome,Código (SKU)\n"Caneta, azul",CAN-1\n\nLápis,LAP-1\n');
    expect(sheet.delimiter).toBe(',');
    expect(sheet.rows.map((row) => [row.rowNumber, row.cells])).toEqual([
      [1, ['Nome', 'Código (SKU)']],
      [2, ['Caneta, azul', 'CAN-1']],
      [4, ['Lápis', 'LAP-1']],
    ]);
  });

  it('valor começando com = + - @ continua texto (CSV não tem fórmula)', () => {
    const sheet = parseCsv('Nome;Obs\n=1+1;@SOMA(A1)\n+55 11;-3\n');
    expect(sheet.rows[1]!.cells).toEqual(['=1+1', '@SOMA(A1)']);
    expect(sheet.rows[1]!.formulaColumns).toEqual([]);
    expect(sheet.rows[2]!.cells).toEqual(['+55 11', '-3']);
  });

  it('mais de 20 000 linhas de dados → IMPORT_TOO_MANY_ROWS', () => {
    const text = `Nome\n${'x\n'.repeat(IMPORT_LIMITS.maxRows + 1)}`;
    expectImportError(() => parseCsv(text), 'IMPORT_TOO_MANY_ROWS');
  });

  it('célula longa demais e colunas demais são recusadas', () => {
    expectImportError(() => parseCsv(`Nome\n${'a'.repeat(IMPORT_LIMITS.maxCellChars + 1)}\n`), 'IMPORT_CELL_TOO_LONG');
    expectImportError(() => parseCsv(`${Array.from({ length: IMPORT_LIMITS.maxColumns + 1 }, (_, i) => `c${i}`).join(';')}\n`), 'IMPORT_TOO_MANY_COLUMNS');
  });

  it('aspas sem fechar → IMPORT_FILE_INVALID', () => {
    expectImportError(() => parseCsv('Nome\n"sem fim\n'), 'IMPORT_FILE_INVALID');
  });

  it('UTF-16 com BOM (Texto Unicode do Excel) com tabulação', () => {
    const decoded = decodeSpreadsheetText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Nome\tCidade\nJoão\tSão Paulo\n', 'utf16le')]));
    expect(decoded.encoding).toBe('utf-16le');
    const sheet = parseCsv(decoded.text);
    expect(sheet.delimiter).toBe('\t');
    expect(sheet.rows[1]!.cells).toEqual(['João', 'São Paulo']);
  });
});

describe('F2-E1: XLSX', () => {
  it('1ª aba, textos em sharedStrings, números como texto; fórmula =1+1 vira texto "=1+1" e é marcada', () => {
    const sheet = parseXlsx(fixture('produtos-dz23.xlsx'));
    expect(sheet.rows[0]!.cells.slice(0, 4)).toEqual(['Nome', 'Código (SKU)', 'Unidade', 'Preço de venda']);
    expect(sheet.rows[1]!.cells.slice(0, 4)).toEqual(['Shampoo Sintético 300 ml', 'SHAMP-300', 'UN', '39,90']);
    expect(sheet.rows[2]!.cells[3]).toBe('45.5');
    expect(sheet.rows[3]!.cells[3]).toBe('=1+1');
    expect(sheet.rows[3]!.formulaColumns).toEqual([3]);
    expect(sheet.rows[1]!.formulaColumns).toEqual([]);
  });

  it('texto embutido, células puladas, booleano e só a primeira aba', () => {
    const sheet = parseXlsx(buildXlsx([
      ['Nome', null, 'Ativo'],
      ['Caneta & Cia <azul>', null, true],
    ], { secondSheet: [['NAO LER']] }));
    expect(sheet.rows.map((row) => row.cells)).toEqual([['Nome', '', 'Ativo'], ['Caneta & Cia <azul>', '', 'VERDADEIRO']]);
  });

  it('bomba.xlsx (descompacta para 60 MB) → IMPORT_FILE_TOO_LARGE, sem estourar memória', () => {
    const error = expectImportError(() => parseXlsx(fixture('bomba.xlsx')), 'IMPORT_FILE_TOO_LARGE');
    expect(error.statusCode).toBe(413);
  });

  it('bomba que MENTE o tamanho no diretório do ZIP também para no teto (limite de saída do inflate)', () => {
    const bomb = Buffer.from(buildXlsx([['Nome'], ['A']], { sheetPaddingBytes: 60 * 1024 * 1024 }));
    // Reescreve o tamanho descompactado declarado da planilha para 100 bytes (o diretório central mente).
    const central = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    for (let at = bomb.indexOf(central); at >= 0; at = bomb.indexOf(central, at + 4)) {
      const name = bomb.toString('utf8', at + 46, at + 46 + bomb.readUInt16LE(at + 28));
      if (name === 'xl/worksheets/sheet1.xml') bomb.writeUInt32LE(100, at + 24);
    }
    const error = expectImportError(() => parseXlsx(bomb), 'IMPORT_FILE_TOO_LARGE');
    expect(error.statusCode).toBe(413);
  });

  it('pasta com macro (.xlsm) → IMPORT_FILE_ACTIVE_CONTENT', () => {
    expectImportError(() => parseXlsx(buildXlsx([['Nome']], { macro: true })), 'IMPORT_FILE_ACTIVE_CONTENT');
  });

  it('DOCTYPE/entidade no XML → IMPORT_FILE_INVALID (nenhuma entidade é expandida)', () => {
    const prologue = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]>';
    expectImportError(() => parseXlsx(buildXlsx([['&a;']], { sheetPrologue: prologue })), 'IMPORT_FILE_INVALID');
  });

  it('XML adulterado: milhares de tags sem fechar é recusado rápido (leitura linear); linha repetida/fora de ordem é recusada', () => {
    const open = `<worksheet><sheetData>${'<row r="1"><c r="A1"><v>1</v></c>'.repeat(200_000)}</sheetData></worksheet>`;
    const started = performance.now();
    expectImportError(() => parseXlsx(buildXlsx([], { sheetXml: open })), 'IMPORT_FILE_INVALID');
    expect(performance.now() - started).toBeLessThan(3000);
    const repeated = '<worksheet><sheetData><row r="2"><c r="A2" t="inlineStr"><is><t>a</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>b</t></is></c></row></sheetData></worksheet>';
    expectImportError(() => parseXlsx(buildXlsx([], { sheetXml: repeated })), 'IMPORT_FILE_INVALID');
    const far = '<worksheet><sheetData><row r="9999999"><c r="A9999999" t="inlineStr"><is><t>a</t></is></c></row></sheetData></worksheet>';
    expectImportError(() => parseXlsx(buildXlsx([], { sheetXml: far })), 'IMPORT_FILE_INVALID');
  });

  it('ZIP corrompido ou sem a planilha → IMPORT_FILE_INVALID', () => {
    expectImportError(() => parseXlsx(Buffer.from('PK\u0003\u0004 lixo', 'latin1')), 'IMPORT_FILE_INVALID');
    expectImportError(() => parseXlsx(zip([{ name: 'qualquer.txt', data: Buffer.from('x') }])), 'IMPORT_FILE_INVALID');
  });
});

describe('F2-E1: detecção do tipo de arquivo', () => {
  it('xlsx pelo começo do ZIP, csv por texto; .xls antigo, PDF e binário são recusados', () => {
    expect(parseSpreadsheet(fixture('produtos-dz23.xlsx')).kind).toBe('xlsx');
    expect(parseSpreadsheet(fixture('windows-1252.csv')).kind).toBe('csv');
    expectImportError(() => parseSpreadsheet(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])), 'IMPORT_FILE_TYPE_UNSUPPORTED');
    expectImportError(() => parseSpreadsheet(Buffer.from('%PDF-1.7\n', 'latin1')), 'IMPORT_FILE_TYPE_UNSUPPORTED');
    expectImportError(() => parseSpreadsheet(Buffer.from([0x41, 0x00, 0x42, 0x00, 0x00, 0x00, 0x01])), 'IMPORT_FILE_TYPE_UNSUPPORTED');
  });

  it('arquivo vazio → IMPORT_FILE_EMPTY; acima de 10 MB → IMPORT_FILE_TOO_LARGE', () => {
    expectImportError(() => parseSpreadsheet(Buffer.alloc(0)), 'IMPORT_FILE_EMPTY');
    expectImportError(() => parseSpreadsheet(Buffer.from('\n\n  \n')), 'IMPORT_FILE_EMPTY');
    expectImportError(() => parseSpreadsheet(Buffer.alloc(IMPORT_LIMITS.maxFileBytes + 1, 0x61)), 'IMPORT_FILE_TOO_LARGE');
  });
});
