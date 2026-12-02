import { crc32, inflateRawSync } from 'node:zlib';

import { IMPORT_LIMITS, ImportError } from '../import.types.js';

import type { ParsedSheet, SheetRow } from '../import.types.js';

/**
 * F2-E1: XLSX enviado pelo usuário, sem dependência nova (decisão registrada no relatório da E1):
 * o pacote é um ZIP; lemos o diretório central e descompactamos SÓ as partes necessárias com
 * `inflateRawSync` e `maxOutputLength` — a soma do que sai nunca passa de 50 MB, então uma "bomba"
 * de ZIP para no teto em vez de encher a memória (IMPORT_FILE_TOO_LARGE). CRC conferido.
 *
 * Segurança do conteúdo:
 *   - só a 1ª aba; outras abas, imagens, links externos e conexões nem são abertos;
 *   - pasta com macro (vbaProject.bin ou tipo macroEnabled) → IMPORT_FILE_ACTIVE_CONTENT;
 *   - XML com DOCTYPE/ENTITY → IMPORT_FILE_INVALID (nenhuma entidade é expandida: só as 5 do XML e
 *     referência numérica);
 *   - célula com fórmula: o texto é a própria fórmula ("=1+1") e a coluna vai em `formulaColumns`;
 *     o valor calculado guardado no arquivo é ignorado (nunca confiamos no resultado da fórmula).
 * Zip64 e ZIP criptografado não são aceitos (planilha de até 10 MB não precisa de Zip64).
 */
type ZipEntry = { name: string; method: number; flags: number; crc: number; compressedSize: number; size: number; offset: number };

/** Última linha de uma planilha do Excel (e o teto do número da linha no banco). */
const MAX_SHEET_ROW = 1_048_576;
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

function invalid(detail?: string): ImportError {
  return new ImportError('IMPORT_FILE_INVALID', undefined, detail ? { detail } : {});
}

function readCentralDirectory(buffer: Buffer): Map<string, ZipEntry> {
  const searchFrom = Math.max(0, buffer.length - 22 - 0xffff);
  let eocd = -1;
  for (let at = buffer.length - 22; at >= searchFrom; at -= 1) {
    if (buffer.readUInt32LE(at) === EOCD_SIGNATURE) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw invalid('zip-sem-diretorio');
  const count = buffer.readUInt16LE(eocd + 10);
  const size = buffer.readUInt32LE(eocd + 12);
  const start = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) throw invalid('zip64');
  if (count > 10_000 || start + size > eocd) throw invalid('zip-diretorio');
  const entries = new Map<string, ZipEntry>();
  let at = start;
  let declared = 0;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== CENTRAL_SIGNATURE) throw invalid('zip-entrada');
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const crc = buffer.readUInt32LE(at + 16);
    const compressedSize = buffer.readUInt32LE(at + 20);
    const uncompressed = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const offset = buffer.readUInt32LE(at + 42);
    if (compressedSize === 0xffffffff || uncompressed === 0xffffffff || offset === 0xffffffff) throw invalid('zip64');
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    declared += uncompressed;
    if (declared > IMPORT_LIMITS.maxUncompressedBytes) throw new ImportError('IMPORT_FILE_TOO_LARGE');
    entries.set(name.replace(/^\/+/u, ''), { name, method, flags, crc, compressedSize, size: uncompressed, offset });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

class ZipReader {
  private readonly entries: Map<string, ZipEntry>;
  private budget = IMPORT_LIMITS.maxUncompressedBytes;

  constructor(private readonly buffer: Buffer) {
    this.entries = readCentralDirectory(buffer);
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  /** Texto UTF-8 da parte; `null` se ela não existe. */
  text(name: string): string | null {
    const entry = this.entries.get(name);
    if (!entry) return null;
    if ((entry.flags & 0x1) !== 0) throw invalid('zip-criptografado');
    const at = entry.offset;
    if (at + 30 > this.buffer.length || this.buffer.readUInt32LE(at) !== LOCAL_SIGNATURE) throw invalid('zip-local');
    const dataStart = at + 30 + this.buffer.readUInt16LE(at + 26) + this.buffer.readUInt16LE(at + 28);
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > this.buffer.length) throw invalid('zip-truncado');
    const compressed = this.buffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (entry.method === 0) {
      data = compressed;
    } else if (entry.method === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: this.budget + 1 });
      } catch (error) {
        if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) throw new ImportError('IMPORT_FILE_TOO_LARGE');
        throw invalid('zip-deflate');
      }
    } else {
      throw invalid('zip-metodo');
    }
    if (data.length > this.budget) throw new ImportError('IMPORT_FILE_TOO_LARGE');
    this.budget -= data.length;
    if (data.length !== entry.size || crc32(data) !== entry.crc) throw invalid('zip-crc');
    return data.toString('utf8');
  }
}

/* ------------------------------------------------------------------------------------------------
 * XML mínimo (só o que a planilha usa). Nada de DTD nem entidade definida no arquivo.
 * ---------------------------------------------------------------------------------------------- */

function assertPlainXml(xml: string): void {
  if (/<!DOCTYPE|<!ENTITY/iu.test(xml)) throw invalid('xml-doctype');
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/gu, (whole, ref: string) => {
    if (ref.startsWith('#x') || ref.startsWith('#X')) return safeCodePoint(Number.parseInt(ref.slice(2), 16), whole);
    if (ref.startsWith('#')) return safeCodePoint(Number.parseInt(ref.slice(1), 10), whole);
    const named = NAMED_ENTITIES[ref];
    if (named === undefined) throw invalid('xml-entidade');
    return named;
  });
}

function safeCodePoint(code: number, fallback: string): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return fallback;
  return String.fromCodePoint(code);
}

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'u').exec(tag);
  if (!match) return null;
  return decodeXml(match[2] ?? match[3] ?? '');
}

/**
 * Elementos `<tag ...>...</tag>` ou `<tag .../>` em ordem, por varredura LINEAR com indexOf (sem
 * regex "qualquer coisa até o fechamento", que fica quadrática quando o arquivo traz muitas tags
 * abertas sem fechar). Tag sem fechamento → IMPORT_FILE_INVALID. A planilha não aninha uma tag
 * dentro de outra de mesmo nome (row, c, si, t, f, v, is).
 */
function* elements(xml: string, tag: string): Generator<{ open: string; inner: string | null }> {
  const opener = new RegExp(`<${tag}(?=[\\s/>])`, 'gu');
  const close = `</${tag}>`;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(xml)) !== null) {
    const openEnd = xml.indexOf('>', match.index);
    if (openEnd < 0) throw invalid('xml-truncado');
    const open = xml.slice(match.index, openEnd + 1);
    if (open.endsWith('/>')) {
      opener.lastIndex = openEnd + 1;
      yield { open, inner: null };
      continue;
    }
    const closeAt = xml.indexOf(close, openEnd + 1);
    if (closeAt < 0) throw invalid('xml-truncado');
    opener.lastIndex = closeAt + close.length;
    yield { open, inner: xml.slice(openEnd + 1, closeAt) };
  }
}

function firstElement(xml: string, tag: string): { open: string; inner: string | null } | null {
  for (const element of elements(xml, tag)) return element;
  return null;
}

/** Junta todos os `<t>` de um trecho (texto rico em várias partes), sem os `<rPh>` (fonética). */
function textRuns(fragment: string): string {
  let withoutPhonetic = '';
  let at = 0;
  for (;;) {
    const start = fragment.indexOf('<rPh', at);
    if (start < 0) break;
    const end = fragment.indexOf('</rPh>', start);
    if (end < 0) throw invalid('xml-truncado');
    withoutPhonetic += fragment.slice(at, start);
    at = end + '</rPh>'.length;
  }
  withoutPhonetic += fragment.slice(at);
  let out = '';
  for (const element of elements(withoutPhonetic, 't')) out += decodeXml(element.inner ?? '');
  return out;
}

function columnIndex(ref: string | null): number | null {
  if (!ref) return null;
  const match = /^([A-Z]{1,3})\d+$/u.exec(ref.toUpperCase());
  if (!match) return null;
  let index = 0;
  for (const letter of match[1]!) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

function rowIndex(ref: string | null): number | null {
  const match = ref ? /(\d+)$/u.exec(ref) : null;
  return match ? Number(match[1]) : null;
}

function readSharedStrings(xml: string | null): string[] {
  if (xml === null) return [];
  assertPlainXml(xml);
  const strings: string[] = [];
  for (const element of elements(xml, 'si')) strings.push(element.inner === null ? '' : textRuns(element.inner));
  return strings;
}

function firstSheetPath(zip: ZipReader): string {
  const workbook = zip.text('xl/workbook.xml');
  const rels = zip.text('xl/_rels/workbook.xml.rels');
  if (workbook !== null && rels !== null) {
    assertPlainXml(workbook);
    assertPlainXml(rels);
    const sheet = /<sheet\b[^>]*>/u.exec(workbook)?.[0];
    const relationId = sheet ? (attribute(sheet, 'r:id') ?? attribute(sheet, 'id')) : null;
    if (relationId) {
      for (const match of rels.matchAll(/<Relationship\b[^>]*>/gu)) {
        if (attribute(match[0], 'Id') !== relationId) continue;
        const target = attribute(match[0], 'Target') ?? '';
        if (/^[a-z]+:/iu.test(target) || target.includes('..')) throw invalid('aba-fora-do-pacote');
        const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
        if (zip.has(path)) return path;
      }
    }
  }
  if (zip.has('xl/worksheets/sheet1.xml')) return 'xl/worksheets/sheet1.xml';
  throw invalid('sem-planilha');
}

function cellValue(cellOpen: string, inner: string, strings: readonly string[]): { value: string; formula: boolean } {
  const formula = firstElement(inner, 'f');
  if (formula) return { value: `=${decodeXml(formula.inner ?? '')}`, formula: true };
  const type = attribute(cellOpen, 't');
  if (type === 'inlineStr') {
    const inline = firstElement(inner, 'is');
    return { value: inline?.inner ? textRuns(inline.inner) : '', formula: false };
  }
  const raw = firstElement(inner, 'v');
  const value = raw?.inner ? decodeXml(raw.inner) : '';
  if (type === 's') {
    const index = Number(value);
    if (!Number.isInteger(index) || index < 0 || index >= strings.length) throw invalid('texto-compartilhado');
    return { value: strings[index]!, formula: false };
  }
  if (type === 'b') return { value: value === '1' ? 'VERDADEIRO' : value === '0' ? 'FALSO' : value, formula: false };
  return { value, formula: false };
}

export function parseXlsx(buffer: Buffer): ParsedSheet {
  const zip = new ZipReader(buffer);
  const contentTypes = zip.text('[Content_Types].xml');
  if (zip.names().some((name) => /vbaProject\.bin$/iu.test(name)) || (contentTypes !== null && /macroEnabled/iu.test(contentTypes))) {
    throw new ImportError('IMPORT_FILE_ACTIVE_CONTENT');
  }
  const sheetPath = firstSheetPath(zip);
  const strings = readSharedStrings(zip.text('xl/sharedStrings.xml'));
  const sheet = zip.text(sheetPath);
  if (sheet === null) throw invalid('sem-planilha');
  assertPlainXml(sheet);

  const rows: SheetRow[] = [];
  let nextRow = 1;
  let dataRows = 0;
  for (const rowElement of elements(sheet, 'row')) {
    const rowNumber = rowIndex(attribute(rowElement.open, 'r')) ?? nextRow;
    // Linha repetida, fora de ordem ou além do limite do Excel: arquivo adulterado.
    if (rowNumber < nextRow || rowNumber > MAX_SHEET_ROW) throw invalid('linha-fora-de-ordem');
    nextRow = rowNumber + 1;
    const cells: string[] = [];
    const formulaColumns: number[] = [];
    let nextColumn = 0;
    for (const cellElement of elements(rowElement.inner ?? '', 'c')) {
      const column = columnIndex(attribute(cellElement.open, 'r')) ?? nextColumn;
      if (column < nextColumn) throw invalid('coluna-fora-de-ordem');
      nextColumn = column + 1;
      if (column >= IMPORT_LIMITS.maxColumns) throw new ImportError('IMPORT_TOO_MANY_COLUMNS');
      const { value, formula } = cellValue(cellElement.open, cellElement.inner ?? '', strings);
      if (value.length > IMPORT_LIMITS.maxCellChars) throw new ImportError('IMPORT_CELL_TOO_LONG', undefined, { row: rowNumber });
      while (cells.length < column) cells.push('');
      cells[column] = value;
      if (formula) formulaColumns.push(column);
    }
    if (!cells.some((value) => value.trim() !== '')) continue;
    if (rows.length > 0) dataRows += 1;
    if (dataRows > IMPORT_LIMITS.maxRows) throw new ImportError('IMPORT_TOO_MANY_ROWS');
    rows.push({ rowNumber, cells: cells.map((value) => value.trim()), formulaColumns });
  }
  return { kind: 'xlsx', rows };
}
