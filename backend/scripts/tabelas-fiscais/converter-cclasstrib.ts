/**
 * F4-B4: conversor das tabelas `cclasstrib`, `ind_op` e `nbs` (com a correlação NBS x indOp x cClassTrib).
 *
 * Fontes oficiais (K1, 2026-12-10), todas planilhas .xlsx:
 *   cclasstrib  Portal Nacional da NF-e, IT 2025.002 v1.71, abas "cClass 2026-09-01" e "CST 2026-09-01"
 *   ind_op      Portal Nacional da NFS-e, Anexo VII (indOp IBS/CBS) v1.03.00, NT 009
 *   nbs         Portal Nacional da NFS-e, Anexo B (lista NBS 2.0) v1.01 + Anexo VIII (correlação) v01.02.00
 *
 * Sem rede e sem biblioteca de planilha: um leitor mínimo de .xlsx (zip + XML do Office) com limites de
 * tamanho. O arquivo é DADO NÃO CONFIÁVEL: nada é corrigido à mão; o que não fecha (cabeçalho diferente,
 * código fora da forma, CST pai inexistente, correlação que cita código desconhecido) recusa a conversão.
 *
 *   npx tsx scripts/tabelas-fiscais/converter-cclasstrib.ts --origem <pasta> --saida <pasta> --bloco <arquivo.json>
 *       [--f2 <cclasstrib.csv.gz da F2>] [--divergencias <arquivo.tsv>]
 *   (<pasta> de origem: cclasstrib/, ind_op/ e nbs/, como em referencia/tabelas-fiscais/originais)
 *
 * Gera `cclasstrib.csv.gz`, `ind_op.csv.gz` e `nbs.csv.gz` (formato `dz23-tabelas-fiscais/2`) e o bloco de cada
 * tabela para o manifesto, que só o coordenador edita. Com `--f2`, escreve também o diff linha a linha da
 * carga da F2 contra a tabela oficial.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync, inflateRawSync } from 'node:zlib';

import { canonicalFiscalAttributes, FISCAL_REFERENCE_MAX_ATTRIBUTE_LIST, FISCAL_REFERENCE_MAX_ATTRIBUTES_BYTES, parseFiscalReferenceCsvTable } from '../../api/src/fiscal-reference/fiscal-reference.import.js';

import type { FiscalAttributes } from '../../api/src/fiscal-reference/fiscal-reference.repository.js';

// ---------------------------------------------------------------------------------------------- tipos

/** Uma linha da planilha: `cells[0]` é a coluna A; célula vazia é `''`. */
export type SheetRow = { rowNumber: number; cells: string[] };
export type XlsxSheet = { name: string; rows: SheetRow[]; merges: string[] };
export type XlsxWorkbook = { sheets: XlsxSheet[] };

export type ConvertedRow = {
  code: string;
  description: string;
  validFrom: string;
  /** Vazio = sem fim. */
  validTo: string;
  /** JSON canônico (ou vazio = `{}`). */
  attributes: string;
  parentCode: string;
};

export type SourceMeta = {
  tipo: 'cclasstrib' | 'ind_op' | 'nbs';
  arquivo: string;
  source: string;
  sourceVersion: string;
  vigencia: string;
  conversao: string;
  origem: { url: string; arquivo_original: string; baixado_em: string; sha256: string; bytes: number };
  detalhes: Record<string, string | number | boolean>;
};

// ------------------------------------------------------------------------------------- leitor de .xlsx

const MAX_XLSX_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 200_000;
const MAX_COLUMNS = 256;
const MAX_MERGE_CELLS = 2_000_000;
const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

const zipError = (message: string): never => {
  throw new Error(`XLSX: ${message}`);
};

type ZipEntry = { name: string; method: number; compressedSize: number; size: number; crc: number; headerOffset: number };

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function parseZipDirectory(buffer: Buffer): Map<string, ZipEntry> {
  if (buffer.length < 22 || buffer.length > MAX_XLSX_BYTES) return zipError('não é um arquivo zip válido (tamanho fora do esperado).');
  let end = -1;
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 22 - 0xffff); index -= 1) {
    if (buffer.readUInt32LE(index) === EOCD) {
      end = index;
      break;
    }
  }
  if (end < 0) return zipError('não é um arquivo zip válido (sem o fim do diretório).');
  const count = buffer.readUInt16LE(end + 10);
  const directoryOffset = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || directoryOffset === 0xffffffff) return zipError('zip64 não é aceito.');
  const entries = new Map<string, ZipEntry>();
  let offset = directoryOffset;
  try {
    for (let index = 0; index < count; index += 1) {
      if (buffer.readUInt32LE(offset) !== CENTRAL) return zipError('diretório do zip corrompido.');
      const flags = buffer.readUInt16LE(offset + 8);
      if ((flags & 1) !== 0) return zipError('o arquivo está criptografado.');
      const nameLength = buffer.readUInt16LE(offset + 28);
      const extraLength = buffer.readUInt16LE(offset + 30);
      const commentLength = buffer.readUInt16LE(offset + 32);
      const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
      entries.set(name, {
        name,
        method: buffer.readUInt16LE(offset + 10),
        crc: buffer.readUInt32LE(offset + 16),
        compressedSize: buffer.readUInt32LE(offset + 20),
        size: buffer.readUInt32LE(offset + 24),
        headerOffset: buffer.readUInt32LE(offset + 42),
      });
      offset += 46 + nameLength + extraLength + commentLength;
    }
  } catch (error) {
    if (error instanceof RangeError) return zipError('diretório do zip corrompido.');
    throw error;
  }
  return entries;
}

function extractEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  if (entry.size > MAX_ENTRY_BYTES) return zipError(`a entrada ${entry.name} passa do limite de ${MAX_ENTRY_BYTES} bytes descompactada.`);
  let data: Buffer;
  try {
    if (buffer.readUInt32LE(entry.headerOffset) !== LOCAL) return zipError(`cabeçalho local de ${entry.name} corrompido.`);
    const start = entry.headerOffset + 30 + buffer.readUInt16LE(entry.headerOffset + 26) + buffer.readUInt16LE(entry.headerOffset + 28);
    const packed = buffer.subarray(start, start + entry.compressedSize);
    if (packed.length !== entry.compressedSize) return zipError(`a entrada ${entry.name} está truncada.`);
    if (entry.method === 0) data = packed;
    else if (entry.method === 8) data = inflateRawSync(packed, { maxOutputLength: MAX_ENTRY_BYTES });
    else return zipError(`método de compressão ${entry.method} não é aceito.`);
  } catch (error) {
    if (error instanceof RangeError && /output|buffer/iu.test(error.message)) return zipError(`a entrada ${entry.name} passa do limite de ${MAX_ENTRY_BYTES} bytes descompactada.`);
    if (error instanceof Error && error.message.startsWith('XLSX:')) throw error;
    return zipError(`a entrada ${entry.name} está corrompida.`);
  }
  if (data.length !== entry.size || crc32(data) !== entry.crc) return zipError(`a entrada ${entry.name} não confere com o tamanho ou o CRC do zip.`);
  return data;
}

/** Decodifica as entidades XML e os escapes `_xHHHH_` do Office. */
function decodeXml(raw: string): string {
  return raw
    .replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/gu, (_match, entity: string) => {
      if (entity.startsWith('#x')) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
      if (entity.startsWith('#')) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
      return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[entity] ?? '';
    })
    .replace(/_x([0-9A-Fa-f]{4})_/gu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`, 'u').exec(tag);
  return match ? decodeXml(match[1]!) : null;
}

/** Texto de um bloco `<si>`/`<is>`: junta os `<t>` e ignora a fonética (`<rPh>`). */
function textOf(block: string): string {
  const clean = block.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gu, '');
  let text = '';
  for (const match of clean.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/gu)) text += decodeXml(match[1] ?? '');
  return text;
}

function columnIndex(reference: string): number {
  const letters = /^([A-Z]{1,3})\d+$/u.exec(reference);
  if (!letters) return zipError(`referência de célula inválida (${reference.slice(0, 12)}).`);
  let index = 0;
  for (const char of letters[1]!) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

function parseSheet(xml: string, sharedStrings: readonly string[], name: string): XlsxSheet {
  const rows: SheetRow[] = [];
  let sequence = 0;
  for (const rowMatch of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/gu)) {
    sequence += 1;
    if (sequence > MAX_ROWS) return zipError(`a aba ${name} passa de ${MAX_ROWS} linhas.`);
    const rowNumber = Number.parseInt(attribute(rowMatch[1]!, 'r') ?? String(sequence), 10);
    const cells: string[] = [];
    for (const cellMatch of (rowMatch[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu)) {
      const reference = attribute(cellMatch[1]!, 'r');
      const index = reference === null ? cells.length : columnIndex(reference);
      if (index >= MAX_COLUMNS) return zipError(`a aba ${name} passa de ${MAX_COLUMNS} colunas.`);
      const type = attribute(cellMatch[1]!, 't');
      const body = cellMatch[2] ?? '';
      let value = '';
      if (type === 'inlineStr') {
        value = textOf(/<is\b[^>]*>([\s\S]*?)<\/is>/u.exec(body)?.[1] ?? '');
      } else {
        const raw = /<v\b[^>]*>([\s\S]*?)<\/v>/u.exec(body)?.[1];
        if (raw !== undefined) {
          if (type === 's') {
            const shared = sharedStrings[Number.parseInt(raw, 10)];
            if (shared === undefined) return zipError(`texto compartilhado ${raw.slice(0, 10)} inexistente na aba ${name}.`);
            value = shared;
          } else if (type === 'e') {
            value = '';
          } else {
            value = decodeXml(raw);
          }
        }
      }
      while (cells.length < index) cells.push('');
      cells[index] = value;
    }
    rows.push({ rowNumber, cells });
  }
  const merges = [...xml.matchAll(/<mergeCell\b[^>]*?\bref="([^"]+)"/gu)].map((match) => match[1]!);
  return { name, rows, merges };
}

/** Lê o .xlsx inteiro (todas as abas), com limites de tamanho. Só texto e números: sem fórmula, sem macro. */
export function readXlsx(bytes: Uint8Array): XlsxWorkbook {
  const buffer = Buffer.from(bytes);
  const directory = parseZipDirectory(buffer);
  const read = (name: string): string => {
    const entry = directory.get(name);
    if (entry === undefined) return zipError(`falta ${name} (a planilha não tem workbook ou está incompleta).`);
    return extractEntry(buffer, entry).toString('utf8');
  };
  const workbook = read('xl/workbook.xml');
  const relations = new Map<string, string>();
  for (const match of read('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b([^>]*?)\/?>/gu)) {
    const id = attribute(match[1]!, 'Id');
    const target = attribute(match[1]!, 'Target');
    if (id !== null && target !== null) relations.set(id, target);
  }
  const sharedStrings: string[] = [];
  if (directory.has('xl/sharedStrings.xml')) {
    for (const match of read('xl/sharedStrings.xml').matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/gu)) sharedStrings.push(textOf(match[1] ?? ''));
  }
  const sheets: XlsxSheet[] = [];
  for (const match of workbook.matchAll(/<sheet\b([^>]*?)\/?>/gu)) {
    const name = attribute(match[1]!, 'name');
    const id = attribute(match[1]!, 'r:id');
    const target = id === null ? undefined : relations.get(id);
    if (name === null || target === undefined) return zipError('aba sem nome ou sem relação no workbook.');
    const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    sheets.push(parseSheet(read(path), sharedStrings, name));
  }
  if (sheets.length === 0) return zipError('o workbook não tem abas.');
  return { sheets };
}

/** A aba cujo nome começa com `prefix` (o nome oficial leva a data: "cClass 2026-09-01"); exatamente uma. */
export function findSheet(workbook: XlsxWorkbook, prefix: string): XlsxSheet {
  const found = workbook.sheets.filter((sheet) => sheet.name.startsWith(prefix));
  if (found.length !== 1) throw new Error(`XLSX: esperava exatamente uma aba "${prefix}…", achei ${found.length}.`);
  return found[0]!;
}

/** Preenche as células de cada intervalo mesclado com o valor da primeira (as outras vêm vazias no arquivo). */
export function expandMerges(sheet: XlsxSheet): SheetRow[] {
  const byRow = new Map<number, string[]>(sheet.rows.map((row) => [row.rowNumber, [...row.cells]]));
  let filled = 0;
  for (const merge of sheet.merges) {
    const match = /^([A-Z]{1,3})(\d+):([A-Z]{1,3})(\d+)$/u.exec(merge);
    if (!match) continue;
    const [firstColumn, lastColumn] = [columnIndex(`${match[1]}1`), columnIndex(`${match[3]}1`)];
    const [firstRow, lastRow] = [Number.parseInt(match[2]!, 10), Number.parseInt(match[4]!, 10)];
    if (lastRow < firstRow || lastColumn < firstColumn || lastRow > MAX_ROWS) return zipError(`intervalo mesclado inválido (${merge}).`);
    filled += (lastRow - firstRow + 1) * (lastColumn - firstColumn + 1);
    if (filled > MAX_MERGE_CELLS) return zipError('células mescladas demais.');
    const value = byRow.get(firstRow)?.[firstColumn] ?? '';
    if (value === '') continue;
    for (let rowNumber = firstRow; rowNumber <= lastRow; rowNumber += 1) {
      const cells = byRow.get(rowNumber) ?? [];
      byRow.set(rowNumber, cells);
      for (let column = firstColumn; column <= lastColumn; column += 1) {
        while (cells.length <= column) cells.push('');
        if (cells[column] === '') cells[column] = value;
      }
    }
  }
  return [...byRow.entries()].sort(([a], [b]) => a - b).map(([rowNumber, cells]) => ({ rowNumber, cells }));
}

/** Data do Excel (dias desde 1899-12-30, inteiro) em AAAA-MM-DD; só 2000-01-01 a 2099-12-31. */
export function excelSerialToIso(value: string): string {
  if (!/^\d{1,6}$/u.test(value)) throw new Error(`valor "${value.slice(0, 20)}" não é uma data do Excel (número inteiro de dias).`);
  const days = Number.parseInt(value, 10);
  if (days < 36526 || days > 73050) throw new Error(`valor ${value} não é uma data do Excel entre 2000 e 2099.`);
  return new Date(Date.UTC(1899, 11, 30) + days * 86_400_000).toISOString().slice(0, 10);
}

// --------------------------------------------------------------------------------------- utilidades

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** NFC, controles e espaços (inclusive o não separável) viram um espaço só, sem pontas. */
function cleanText(value: string | undefined): string {
  let text = '';
  for (const char of (value ?? '').normalize('NFC')) text += char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f ? ' ' : char;
  return text.replace(/\s+/gu, ' ').trim();
}

const MAX_DESCRIPTION = 1000;

function checkHeader(rows: readonly SheetRow[], expected: readonly string[], what: string): void {
  const header = rows[0]?.cells ?? [];
  const same = header.length >= expected.length
    && expected.every((name, index) => cleanText(header[index]) === name)
    && header.slice(expected.length).every((cell) => cleanText(cell) === '');
  if (!same) throw new Error(`${what}: cabeçalho diferente do oficial (esperava ${expected.length} colunas: ${expected.slice(0, 4).join(' | ')} …).`);
}

const isBlankRow = (row: SheetRow): boolean => row.cells.every((cell) => cleanText(cell) === '');

function attributesText(attributes: Record<string, string | number | boolean | string[]>, where: string): string {
  if (Object.keys(attributes).length === 0) return '';
  for (const [key, value] of Object.entries(attributes)) {
    if (Array.isArray(value) && value.length > FISCAL_REFERENCE_MAX_ATTRIBUTE_LIST) {
      throw new Error(`${where}: a lista ${key} tem ${value.length} itens, o limite do importador é ${FISCAL_REFERENCE_MAX_ATTRIBUTE_LIST}.`);
    }
  }
  const text = canonicalFiscalAttributes(attributes as FiscalAttributes);
  if (Buffer.byteLength(text, 'utf8') > FISCAL_REFERENCE_MAX_ATTRIBUTES_BYTES) throw new Error(`${where}: attributes passa de ${FISCAL_REFERENCE_MAX_ATTRIBUTES_BYTES} bytes.`);
  return text;
}

const byCodeThenDate = (a: ConvertedRow, b: ConvertedRow): number => (a.code < b.code ? -1 : a.code > b.code ? 1 : a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : 0);

// ---------------------------------------------------------------------------------------- cClassTrib

type ColumnUse = 'parent' | 'code' | 'name' | 'longtext' | 'text' | 'number' | 'date' | 'valid_from' | 'valid_to' | 'omit';
type ColumnSpec = { header: string; use: ColumnUse; key?: string };

/**
 * As 43 colunas da aba cClass, na ordem oficial. `key` é o nome oficial da coluna escrito na forma de chave do
 * importador (letras minúsculas separadas por `_`, até 40, sem dígito): maiúscula depois de minúscula vira `_`
 * (`pRedIBS` → `p_red_ibs`, `ind_gTribRegular` → `ind_g_trib_regular`). Ficam de fora: o texto dos artigos de lei
 * (F a I, longos; o original guarda), o CST (vira `parent_code`), a vigência (vira `valid_from`/`valid_to`) e
 * `indNF3e` (a chave teria dígito, que o importador não aceita: pendência com a B1).
 */
const CCLASSTRIB_COLUMNS: readonly ColumnSpec[] = [
  { header: 'CST-IBS/CBS', use: 'parent' },
  { header: 'Descrição CST-IBS/CBS', use: 'omit' },
  { header: 'cClassTrib', use: 'code' },
  { header: 'Nome cClassTrib', use: 'name' },
  { header: 'Descrição cClassTrib', use: 'longtext', key: 'descricao_c_class_trib' },
  { header: 'LC Redação', use: 'omit' },
  { header: 'LC 214/25', use: 'omit' },
  { header: 'Regulamento CBS', use: 'omit' },
  { header: 'Regulamento IBS', use: 'omit' },
  { header: 'Tipo de Alíquota', use: 'text', key: 'tipo_de_aliquota' },
  { header: 'pRedIBS', use: 'number', key: 'p_red_ibs' },
  { header: 'pRedCBS', use: 'number', key: 'p_red_cbs' },
  { header: 'ind_gTribRegular', use: 'number', key: 'ind_g_trib_regular' },
  { header: 'ind_gCredPresOper', use: 'number', key: 'ind_g_cred_pres_oper' },
  { header: 'ind_gMonoPadrao', use: 'number', key: 'ind_g_mono_padrao' },
  { header: 'ind_gMonoReten', use: 'number', key: 'ind_g_mono_reten' },
  { header: 'ind_gMonoRet', use: 'number', key: 'ind_g_mono_ret' },
  { header: 'ind_gpBioDiferenca', use: 'number', key: 'ind_gp_bio_diferenca' },
  { header: 'ind_gEstornoCred', use: 'number', key: 'ind_g_estorno_cred' },
  { header: 'tpRBSN', use: 'number', key: 'tp_rbsn' },
  { header: 'tpDoacao', use: 'number', key: 'tp_doacao' },
  { header: 'dIniVig', use: 'valid_from' },
  { header: 'dFimVig', use: 'valid_to' },
  { header: 'DataAtualização', use: 'date', key: 'data_atualizacao' },
  { header: 'indNFeABI', use: 'number', key: 'ind_nfe_abi' },
  { header: 'indNFe', use: 'number', key: 'ind_nfe' },
  { header: 'indNFCe', use: 'number', key: 'ind_nfce' },
  { header: 'indCTe', use: 'number', key: 'ind_cte' },
  { header: 'indCTeOS', use: 'number', key: 'ind_cte_os' },
  { header: 'indBPe', use: 'number', key: 'ind_bpe' },
  { header: 'indBPeTA', use: 'number', key: 'ind_bpe_ta' },
  { header: 'indBPeTM', use: 'number', key: 'ind_bpe_tm' },
  { header: 'indNF3e', use: 'omit' },
  { header: 'indNFSe', use: 'number', key: 'ind_nfse' },
  { header: 'indNFSe Via', use: 'number', key: 'ind_nfse_via' },
  { header: 'indNFCom', use: 'number', key: 'ind_nfcom' },
  { header: 'indNFAg', use: 'number', key: 'ind_nfag' },
  { header: 'indNFGas', use: 'number', key: 'ind_nfgas' },
  { header: 'indDERE', use: 'number', key: 'ind_dere' },
  { header: 'indDIR', use: 'number', key: 'ind_dir' },
  { header: 'indDUIMP', use: 'number', key: 'ind_duimp' },
  { header: 'ANEXO', use: 'text', key: 'anexo' },
  { header: 'Link', use: 'text', key: 'link' },
];

export const CCLASSTRIB_HEADERS: readonly string[] = CCLASSTRIB_COLUMNS.map((column) => column.header);
export const CCLASSTRIB_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set(CCLASSTRIB_COLUMNS.flatMap((column) => (column.key === undefined ? [] : [column.key])));

/** Códigos da aba CST (coluna A), 3 dígitos: o `parent_code` de cada cClassTrib precisa estar aqui. */
export function parseCstCodes(rows: readonly SheetRow[]): Set<string> {
  if (cleanText(rows[0]?.cells[0]) !== 'CST-IBS/CBS') throw new Error('CST: cabeçalho diferente do oficial (a coluna A deve ser "CST-IBS/CBS").');
  const codes = new Set<string>();
  for (const row of rows.slice(1)) {
    const code = cleanText(row.cells[0]);
    if (code === '') continue;
    if (!/^\d{3}$/u.test(code)) throw new Error(`CST: código ${JSON.stringify(code.slice(0, 20))} fora da forma (3 dígitos), linha ${row.rowNumber}.`);
    codes.add(code);
  }
  return codes;
}

function isoDate(cell: string | undefined, header: string, where: string): string {
  try {
    return excelSerialToIso(cleanText(cell));
  } catch (error) {
    throw new Error(`${where}: ${header}: ${(error as Error).message}`, { cause: error });
  }
}

export function convertCClassTrib(rows: readonly SheetRow[], cstCodes: ReadonlySet<string>): ConvertedRow[] {
  checkHeader(rows, CCLASSTRIB_HEADERS, 'cClassTrib');
  const converted: ConvertedRow[] = [];
  const seen = new Set<string>();
  for (const row of rows.slice(1)) {
    if (isBlankRow(row)) continue;
    const where = `cClassTrib, linha ${row.rowNumber}`;
    let code = '';
    let name = '';
    let parentCode = '';
    let longText = '';
    let validFrom = '';
    let validTo = '';
    const attributes: Record<string, string | number | boolean> = {};
    CCLASSTRIB_COLUMNS.forEach((column, index) => {
      const cell = cleanText(row.cells[index]);
      switch (column.use) {
        case 'code':
          if (!/^\d{6}$/u.test(cell)) throw new Error(`${where}: código ${JSON.stringify(cell.slice(0, 20))} deve ter 6 dígitos.`);
          code = cell;
          break;
        case 'name':
          name = cell;
          break;
        case 'parent':
          parentCode = cell;
          break;
        case 'longtext':
          longText = cell;
          break;
        case 'valid_from':
          validFrom = isoDate(cell, column.header, where);
          break;
        case 'valid_to':
          if (cell !== '') validTo = isoDate(cell, column.header, where);
          break;
        case 'date':
          if (cell !== '') attributes[column.key!] = isoDate(cell, column.header, where);
          break;
        case 'text':
          if (cell !== '') attributes[column.key!] = cell;
          break;
        case 'number': {
          if (cell === '') break;
          const value = Number(cell);
          if (!Number.isFinite(value) || value < 0 || (column.key!.startsWith('p_red_') && value > 100)) {
            throw new Error(`${where}: ${column.header} ${JSON.stringify(cell.slice(0, 20))} não é um número válido.`);
          }
          attributes[column.key!] = value;
          break;
        }
        default:
          break;
      }
    });
    if (name === '') throw new Error(`${where}: nome do cClassTrib vazio.`);
    if (name.length > MAX_DESCRIPTION || hasControlCharacter(name)) throw new Error(`${where}: nome com mais de ${MAX_DESCRIPTION} caracteres.`);
    if (!cstCodes.has(parentCode)) throw new Error(`${where}: CST-IBS/CBS ${JSON.stringify(parentCode.slice(0, 10))} não existe na aba CST.`);
    if (validTo !== '' && validTo < validFrom) throw new Error(`${where}: dFimVig (${validTo}) antes de dIniVig (${validFrom}).`);
    if (longText !== '' && longText !== name) attributes.descricao_c_class_trib = longText;
    const key = `${code}|${validFrom}`;
    if (seen.has(key)) throw new Error(`${where}: cClassTrib ${code} repetido com o mesmo início de vigência.`);
    seen.add(key);
    converted.push({ code, description: name, validFrom, validTo, attributes: attributesText(attributes, where), parentCode });
  }
  if (converted.length === 0) throw new Error('cClassTrib: a aba não tem nenhuma linha de dados.');
  return converted.sort(byCodeThenDate);
}

/** Planilha do cClassTrib inteira: aba "cClass…" (a tabela) e aba "CST…" (o pai de cada linha). */
export function convertCClassTribWorkbook(bytes: Uint8Array): { rows: ConvertedRow[]; cstCodes: Set<string> } {
  const workbook = readXlsx(bytes);
  const cstCodes = parseCstCodes(findSheet(workbook, 'CST').rows);
  return { rows: convertCClassTrib(findSheet(workbook, 'cClass').rows, cstCodes), cstCodes };
}

// ---------------------------------------------------------------------------------------------- indOp

const IND_OP_COLUMNS: readonly ColumnSpec[] = [
  { header: 'Código indOp', use: 'code' },
  { header: 'Tipo de operação', use: 'text', key: 'tipo_de_operacao' },
  { header: 'Característica do fornecimento', use: 'name' },
  { header: 'Local do fornecimento a ser identificado no DFe', use: 'text', key: 'local_do_fornecimento' },
  { header: 'Dispositivo Legal: LC 214/2025', use: 'text', key: 'dispositivo_legal' },
  { header: 'Observação', use: 'text', key: 'observacao' },
  { header: 'indNFe', use: 'text', key: 'ind_nfe' },
  { header: 'indNFSe', use: 'text', key: 'ind_nfse' },
  { header: 'indNFSe Via', use: 'text', key: 'ind_nfse_via' },
  { header: 'NFSeLocIncidIBS', use: 'text', key: 'nfse_loc_incid_ibs' },
];

export const IND_OP_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set(IND_OP_COLUMNS.flatMap((column) => (column.key === undefined ? [] : [column.key])));

/**
 * Anexo VII (indOp). `description` = "Tipo de operação › Característica do fornecimento"; o resto vira atributo.
 * A planilha não traz vigência por linha: `validFrom` é a data da primeira publicação oficial da lista.
 */
export function convertIndOp(rows: readonly SheetRow[], validFrom: string): ConvertedRow[] {
  checkHeader(rows, IND_OP_COLUMNS.map((column) => column.header), 'indOp');
  const converted: ConvertedRow[] = [];
  const seen = new Set<string>();
  for (const row of rows.slice(1)) {
    if (isBlankRow(row)) continue;
    const where = `indOp, linha ${row.rowNumber}`;
    const code = cleanText(row.cells[0]);
    if (!/^\d{6}$/u.test(code)) throw new Error(`${where}: código ${JSON.stringify(code.slice(0, 20))} deve ter 6 dígitos.`);
    if (seen.has(code)) throw new Error(`${where}: código ${code} repetido.`);
    seen.add(code);
    const type = cleanText(row.cells[1]);
    const feature = cleanText(row.cells[2]);
    const description = [type, feature].filter((part) => part !== '').join(' › ');
    if (description === '') throw new Error(`${where}: descrição vazia (tipo de operação e característica do fornecimento).`);
    if (description.length > MAX_DESCRIPTION) throw new Error(`${where}: descrição com mais de ${MAX_DESCRIPTION} caracteres.`);
    const attributes: Record<string, string> = {};
    IND_OP_COLUMNS.forEach((column, index) => {
      const cell = cleanText(row.cells[index]);
      if (column.use === 'text' && cell !== '') attributes[column.key!] = cell;
    });
    converted.push({ code, description, validFrom, validTo: '', attributes: attributesText(attributes, where), parentCode: '' });
  }
  if (converted.length === 0) throw new Error('indOp: a aba não tem nenhuma linha de dados.');
  return converted.sort(byCodeThenDate);
}

// ------------------------------------------------------------------- correlação NBS x indOp x cClassTrib

export type Correlation = {
  /** NBS (9 dígitos) → tuplas "NN.NN:indOp:cClassTrib" distintas e em ordem. */
  byNbs: Map<string, string[]>;
  /** Itens da LC 116 que o anexo lista sem NBS, indOp e cClassTrib. */
  itemsWithoutCorrelation: string[];
};

const VIII_HEADER = ['Item LC 116', 'Descrição Item', 'NBS', 'DESCRIÇÃO NBS', 'COD_ATIV_SN', 'DESCRIÇÃO ATIV_SN', 'INDOP', 'Local incidência IBS', 'cClassTrib', 'nome cClassTrib'] as const;

const NBS_MASK = /^(\d)\.(\d{4})\.(\d{2})\.(\d{2})$/u;

/**
 * Anexo VIII ("tabela geral"), já com as mesclagens expandidas: cada linha é (item, NBS, indOp, cClassTrib).
 * Linha só com o item = item sem correlação; linha com parte dos três = recusa. Todo indOp e cClassTrib citado
 * precisa existir nas tabelas convertidas.
 */
export function parseCorrelacao(rows: readonly SheetRow[], known: { indOp: ReadonlySet<string>; cClassTrib: ReadonlySet<string> }): Correlation {
  checkHeader(rows, VIII_HEADER, 'Anexo VIII');
  const tuples = new Map<string, Set<string>>();
  const withoutCorrelation: string[] = [];
  for (const row of rows.slice(1)) {
    const [item, nbs, indOp, cClass] = [cleanText(row.cells[0]), cleanText(row.cells[2]), cleanText(row.cells[6]), cleanText(row.cells[8])];
    const where = `Anexo VIII, linha ${row.rowNumber}`;
    const filled = [nbs, indOp, cClass].filter((value) => value !== '').length;
    if (filled === 0) {
      if (item !== '' && !withoutCorrelation.includes(item)) withoutCorrelation.push(item);
      continue;
    }
    if (filled < 3 || item === '') throw new Error(`${where}: linha incompleta (item, NBS, indOp e cClassTrib precisam vir juntos).`);
    // Itens da LC 116 (NN.NN) e os códigos 99.NN.NN que o anexo usa para operações fora da lista (ex.: 99.02.01).
    if (!/^\d{2}\.\d{2}(?:\.\d{2})?$/u.test(item)) throw new Error(`${where}: item ${JSON.stringify(item.slice(0, 20))} fora da forma NN.NN ou NN.NN.NN.`);
    const mask = NBS_MASK.exec(nbs);
    if (!mask) throw new Error(`${where}: NBS ${JSON.stringify(nbs.slice(0, 20))} fora da máscara 1.0101.11.00.`);
    if (!known.indOp.has(indOp)) throw new Error(`${where}: indOp ${indOp} não existe na tabela ind_op convertida.`);
    if (!known.cClassTrib.has(cClass)) throw new Error(`${where}: cClassTrib ${cClass} não existe na tabela cclasstrib convertida.`);
    const code = `${mask[1]}${mask[2]}${mask[3]}${mask[4]}`;
    const set = tuples.get(code) ?? new Set<string>();
    set.add(`${item}:${indOp}:${cClass}`);
    tuples.set(code, set);
  }
  const byNbs = new Map<string, string[]>([...tuples.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([code, set]) => [code, [...set].sort()]));
  return { byNbs, itemsWithoutCorrelation: withoutCorrelation };
}

// -------------------------------------------------------------------------------------------------- NBS

/**
 * Anexo B (aba LISTA.NBS_v2.0) → 9 dígitos, mesma regra da carga da F2 (só o nível de subitem, máscara
 * 1.0101.11.00; marcador sem descrição fica de fora) + a correlação do Anexo VIII nos atributos:
 * `ind_op` e `c_class_trib` (listas distintas) e `correlacao_anexo_viii` ("NN.NN:indOp:cClassTrib").
 */
export function convertNbsDetailed(rows: readonly SheetRow[], correlation: Correlation, validFrom: string): { rows: ConvertedRow[]; excluded: string[] } {
  const header = rows[0]?.cells ?? [];
  if (cleanText(header[0]).toUpperCase() !== 'CÓDIGO NBS' || cleanText(header[1]).toUpperCase() !== 'DESCRIÇÃO') {
    throw new Error('NBS: cabeçalho diferente do oficial (CÓDIGO NBS | DESCRIÇÃO).');
  }
  const converted: ConvertedRow[] = [];
  const excluded: string[] = [];
  const seen = new Set<string>();
  for (const row of rows.slice(1)) {
    const raw = cleanText(row.cells[0]);
    const mask = NBS_MASK.exec(raw);
    if (!mask) continue;
    const code = `${mask[1]}${mask[2]}${mask[3]}${mask[4]}`;
    const where = `NBS ${raw}`;
    if (seen.has(code)) throw new Error(`${where}: código repetido.`);
    seen.add(code);
    const description = cleanText(row.cells[1]);
    if (description === '') {
      excluded.push(raw);
      continue;
    }
    if (description.length > MAX_DESCRIPTION) throw new Error(`${where}: descrição com mais de ${MAX_DESCRIPTION} caracteres.`);
    const tuples = correlation.byNbs.get(code);
    const attributes: Record<string, string[]> = {};
    if (tuples !== undefined) {
      attributes.ind_op = [...new Set(tuples.map((tuple) => tuple.split(':')[1]!))].sort();
      attributes.c_class_trib = [...new Set(tuples.map((tuple) => tuple.split(':')[2]!))].sort();
      attributes.correlacao_anexo_viii = tuples;
    }
    converted.push({ code, description, validFrom, validTo: '', attributes: attributesText(attributes, where), parentCode: '' });
  }
  const missing = [...correlation.byNbs.keys()].filter((code) => !seen.has(code));
  if (missing.length > 0) throw new Error(`Anexo VIII cita NBS que não está na lista do Anexo B: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` (+${missing.length - 5})` : ''}.`);
  if (converted.length === 0) throw new Error('NBS: a aba não tem nenhuma linha de dados.');
  return { rows: converted.sort(byCodeThenDate), excluded };
}

export function convertNbs(rows: readonly SheetRow[], correlation: Correlation, validFrom: string): ConvertedRow[] {
  return convertNbsDetailed(rows, correlation, validFrom).rows;
}

// ------------------------------------------------------------------------------------ diff contra a F2

export type DivergenceSituation = 'so_na_f2' | 'so_na_oficial' | 'descricao_diferente' | 'descricao_igual';

export type Divergence = {
  code: string;
  situacao: DivergenceSituation;
  descricaoF2: string;
  nomeOficial: string;
  validFromF2: string;
  validFromOficial: string;
  validToOficial: string;
};

type Described = Pick<ConvertedRow, 'code' | 'description' | 'validFrom'> & { validTo?: string };

/** Compara a carga da F2 com a tabela oficial, código a código (de cada código, a vigência mais recente). */
export function diffCClassTrib(f2: readonly Described[], official: readonly Described[]): Divergence[] {
  const latest = (rows: readonly Described[]): Map<string, Described> => {
    const map = new Map<string, Described>();
    for (const row of rows) {
      const current = map.get(row.code);
      if (current === undefined || row.validFrom > current.validFrom) map.set(row.code, row);
    }
    return map;
  };
  const [oldRows, newRows] = [latest(f2), latest(official)];
  const codes = [...new Set([...oldRows.keys(), ...newRows.keys()])].sort();
  return codes.map((code): Divergence => {
    const [before, after] = [oldRows.get(code), newRows.get(code)];
    let situacao: DivergenceSituation;
    if (before === undefined) situacao = 'so_na_oficial';
    else if (after === undefined) situacao = 'so_na_f2';
    else situacao = cleanText(before.description) === cleanText(after.description) ? 'descricao_igual' : 'descricao_diferente';
    return {
      code,
      situacao,
      descricaoF2: before?.description ?? '',
      nomeOficial: after?.description ?? '',
      validFromF2: before?.validFrom ?? '',
      validFromOficial: after?.validFrom ?? '',
      validToOficial: after?.validTo ?? '',
    };
  });
}

export function renderDivergenceTsv(divergences: readonly Divergence[]): string {
  const field = (value: string): string => value.replace(/[\t\r\n]+/gu, ' ');
  const lines = divergences.map((item) => [item.code, item.situacao, item.descricaoF2, item.nomeOficial, item.validFromF2, item.validFromOficial, item.validToOficial].map(field).join('\t'));
  return `${['codigo\tsituacao\tdescricao_f2\tnome_oficial\tvalid_from_f2\tvalid_from_oficial\tvalid_to_oficial', ...lines].join('\n')}\n`;
}

// ---------------------------------------------------------------------------------- arquivo e manifesto

const csvField = (value: string): string => (/[;"\n\r]/u.test(value) ? `"${value.replace(/"/gu, '""')}"` : value);

/** CSV `;` com aspas RFC 4180 e fim de linha `\n`, como o importador espera. */
export function renderCsv(header: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  return `${[header, ...rows].map((record) => record.map(csvField).join(';')).join('\n')}\n`;
}

export function rowsToCsv(rows: readonly ConvertedRow[], columns: { attributes: boolean; parent: boolean }): string {
  const header = ['code', 'description', 'valid_from', 'valid_to', ...(columns.attributes ? ['attributes'] : []), ...(columns.parent ? ['parent_code'] : [])];
  return renderCsv(header, rows.map((row) => [row.code, row.description, row.validFrom, row.validTo, ...(columns.attributes ? [row.attributes] : []), ...(columns.parent ? [row.parentCode] : [])]));
}

/** gzip sem data (mtime 0) e byte do sistema fixo em "Unix" (3): o mesmo CSV dá os mesmos bytes em qualquer máquina. */
export function gzipDeterministic(bytes: Uint8Array): Buffer {
  const packed = gzipSync(bytes, { level: 9 });
  packed.writeUInt32LE(0, 4);
  packed[9] = 3;
  return packed;
}

export const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const FIRST_PUBLICATION = '2026-01-22';

export const CCLASSTRIB_SOURCE = {
  tipo: 'cclasstrib',
  arquivo: 'cclasstrib.csv.gz',
  source: 'Portal Nacional da NF-e (Receita Federal/ENCAT) — Tabela de Classificação Tributária do IBS e da CBS (cClassTrib e CST IBS/CBS), planilha oficial da IT 2025.002',
  sourceVersion: 'IT 2025.002 v1.71 de 30/10/2026, aba "cClass 2026-09-01": 173 códigos cClassTrib (capturada em 2026-12-10)',
  vigencia: 'dIniVig e dFimVig de cada linha, como publicados (todas começam em 2026-01-01; 220001, 220002 e 220003 trazem dFimVig = dIniVig)',
  conversao: 'Uma linha por cClassTrib da aba cClass: code = cClassTrib (6 dígitos); description = "Nome cClassTrib"; parent_code = CST-IBS/CBS (conferido na aba CST); attributes = colunas do cabeçalho oficial com o nome escrito em snake_case (pRedIBS → p_red_ibs), só as que a linha preenche; "Descrição cClassTrib" só quando difere do nome. Ficam fora: texto dos artigos de lei (colunas F a I), CST (vira parent_code), vigência (vira valid_from/valid_to) e indNF3e (chave com dígito).',
  origem: {
    url: 'https://www.nfe.fazenda.gov.br/portal/exibirArquivo.aspx?conteudo=Lt6DZCZap0g=',
    arquivo_original: 'cclasstrib__Tabela_IT_2025.002_v.1.71_-_cClassTrib.xlsx',
    baixado_em: '2026-12-10',
    sha256: 'd104ce4df4d2fd8ea6329ce794d8d8ce03855f3adc1692b99f5446d87c4c71f8',
    bytes: 167016,
  },
  detalhes: { aba: 'cClass 2026-09-01', aba_cst: 'CST 2026-09-01', ato: 'IT 2025.002 v1.71', ordem: 'code crescente' },
} as const satisfies SourceMeta;

export const IND_OP_SOURCE = {
  tipo: 'ind_op',
  arquivo: 'ind_op.csv.gz',
  validFrom: FIRST_PUBLICATION,
  source: 'Portal Nacional da NFS-e (CGNFS-e/Receita Federal) — Anexo VII, indOp IBS/CBS, NT 009 (NFS-e Nacional)',
  sourceVersion: 'Anexo VII v1.03.00 (NT 009): 40 códigos indOp (capturado em 2026-12-10)',
  vigencia: 'A planilha não traz vigência por linha: valid_from = 2026-01-22, data da primeira publicação oficial da lista (Anexo C v1.01, fontes.json da K1); sem fim',
  conversao: 'Uma linha por indOp: code = Código indOp (6 dígitos); description = "Tipo de operação › Característica do fornecimento"; attributes = as demais colunas do cabeçalho oficial (tipo_de_operacao, local_do_fornecimento, dispositivo_legal, observacao, ind_nfe, ind_nfse, ind_nfse_via, nfse_loc_incid_ibs), só as preenchidas. O Anexo C do clone open_notas_br difere do oficial e não é usado.',
  origem: {
    url: 'https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/rtc/anexovii-indop_ibscbs_v1-03-00-nt009.xlsx',
    arquivo_original: 'anexovii-indop_ibscbs_v1-03-00-nt009.xlsx',
    baixado_em: '2026-12-10',
    sha256: '95f30a44ee94adeea57fb92f3a0337b1e62fdc106f393e73894087889be9e5aa',
    bytes: 27475,
  },
  detalhes: { aba: 'cIndOp Public', ordem: 'code crescente' },
} as const satisfies SourceMeta & { validFrom: string };

export const NBS_SOURCE = {
  tipo: 'nbs',
  arquivo: 'nbs.csv.gz',
  validFrom: FIRST_PUBLICATION,
  source: 'Portal Nacional da NFS-e (CGNFS-e/Receita Federal) — Anexo B, Lista NBS 2.0 (aba LISTA.NBS_v2.0), com a correlação NBS x indOp x cClassTrib do Anexo VIII',
  sourceVersion: 'Anexo B NBS v1.01 de 22/01/2026 + Anexo VIII v01.02.00 de 26/10/2026 (capturados em 2026-12-10)',
  vigencia: 'A lista não traz data por código: valid_from = 2026-01-22, data da versão do Anexo B (a mesma da carga da F2); sem fim',
  conversao: 'Só códigos de 9 dígitos com a máscara 1.0101.11.00 (nível de subitem), como na carga da F2; mesmas 917 linhas e descrições. attributes (só nas NBS que o Anexo VIII cita): ind_op e c_class_trib (listas distintas) e correlacao_anexo_viii (tuplas "item LC 116:indOp:cClassTrib", até 20).',
  origem: {
    url: 'https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/anexo-b-nbs2-lista-servico-nacional-snnfse-v1.01-20260122.xlsx',
    arquivo_original: 'anexo-b-nbs2-lista-servico-nacional-snnfse-v1.01-20260122.xlsx',
    baixado_em: '2026-12-10',
    sha256: 'e74b0be8ad204e458932efb1716225a3fb5703a84e5475ce5c4c6789d1c61b1a',
    bytes: 85008,
  },
  detalhes: {
    aba: 'LISTA.NBS_v2.0',
    ordem: 'code crescente',
    correlacao_arquivo: 'anexo_viii-tabela-correlacao-v01-02-00-20261026.xlsx',
    correlacao_url: 'https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/rtc/anexo_viii-tabela-correlacao-v01-02-00-20261026.xlsx',
    correlacao_sha256: '12cc80bc92687856b47e961b98cdbaa3f8cae568c099b3ef71994e73482ac7d0',
    correlacao_bytes: 151656,
    correlacao_aba: 'tabela geral',
  },
} as const satisfies SourceMeta & { validFrom: string };

export type ManifestEntry = {
  tipo: SourceMeta['tipo'];
  arquivo: string;
  sha256: string;
  bytes: number;
  bytes_descompactado: number;
  linhas: number;
  codigos_distintos: number;
  source: string;
  source_version: string;
  vigencia: string;
  origem: SourceMeta['origem'];
  conversao: string;
  detalhes: SourceMeta['detalhes'];
};

/** Bloco do `manifesto.json` (formato /2) de uma tabela, calculado do próprio arquivo gerado. */
export function buildManifestEntry(meta: SourceMeta, csvGz: Uint8Array): ManifestEntry {
  const text = gunzipSync(csvGz).toString('utf8');
  const lines = text.split('\n').filter((line) => line !== '').slice(1);
  return {
    tipo: meta.tipo,
    arquivo: meta.arquivo,
    sha256: sha256Hex(csvGz),
    bytes: csvGz.length,
    bytes_descompactado: Buffer.byteLength(text, 'utf8'),
    linhas: lines.length,
    codigos_distintos: new Set(lines.map((line) => line.slice(0, line.indexOf(';')))).size,
    source: meta.source,
    source_version: meta.sourceVersion,
    vigencia: meta.vigencia,
    origem: meta.origem,
    conversao: meta.conversao,
    detalhes: meta.detalhes,
  };
}

/** Lê um original conferindo o sha256 e o tamanho que a K1 baixou: arquivo trocado não converte. */
export function readOriginal(path: string, expected: { arquivo_original: string; sha256: string; bytes: number }): Buffer {
  const bytes = readFileSync(path);
  if (sha256Hex(bytes) !== expected.sha256 || bytes.length !== expected.bytes) {
    throw new Error(`${expected.arquivo_original}: sha256 ou tamanho diferente do que a K1 baixou (${expected.sha256}).`);
  }
  return bytes;
}

type Arguments = { origem: string; saida: string; bloco: string; f2?: string; divergencias?: string };

function parseArguments(argv: readonly string[]): Arguments {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) values.set(argv[index] ?? '', argv[index + 1] ?? '');
  const origem = values.get('--origem');
  const saida = values.get('--saida');
  const bloco = values.get('--bloco');
  if (!origem || !saida || !bloco) throw new Error('Uso: --origem <pasta dos originais> --saida <pasta dos .csv.gz> --bloco <manifesto-bloco.json> [--f2 <cclasstrib.csv.gz>] [--divergencias <arquivo.tsv>]');
  const f2 = values.get('--f2');
  const divergencias = values.get('--divergencias');
  return { origem: resolve(origem), saida: resolve(saida), bloco: resolve(bloco), ...(f2 ? { f2: resolve(f2) } : {}), ...(divergencias ? { divergencias: resolve(divergencias) } : {}) };
}

export function main(argv: readonly string[]): void {
  const args = parseArguments(argv);
  const original = (folder: string, origem: SourceMeta['origem']): Buffer => readOriginal(join(args.origem, folder, origem.arquivo_original), origem);
  const correlationOrigin = { arquivo_original: NBS_SOURCE.detalhes.correlacao_arquivo, sha256: NBS_SOURCE.detalhes.correlacao_sha256, bytes: NBS_SOURCE.detalhes.correlacao_bytes };

  const { rows: cclass } = convertCClassTribWorkbook(original('cclasstrib', CCLASSTRIB_SOURCE.origem));
  const indOp = convertIndOp(findSheet(readXlsx(original('ind_op', IND_OP_SOURCE.origem)), 'cIndOp').rows, IND_OP_SOURCE.validFrom);
  const correlationSheet = findSheet(readXlsx(readOriginal(join(args.origem, 'nbs', correlationOrigin.arquivo_original), correlationOrigin)), 'tabela geral');
  const correlation = parseCorrelacao(expandMerges(correlationSheet), { indOp: new Set(indOp.map((row) => row.code)), cClassTrib: new Set(cclass.map((row) => row.code)) });
  const nbs = convertNbsDetailed(findSheet(readXlsx(original('nbs', NBS_SOURCE.origem)), 'LISTA.NBS').rows, correlation, NBS_SOURCE.validFrom);

  mkdirSync(args.saida, { recursive: true });
  const outputs: Array<{ meta: SourceMeta; csv: string }> = [
    { meta: CCLASSTRIB_SOURCE, csv: rowsToCsv(cclass, { attributes: true, parent: true }) },
    { meta: IND_OP_SOURCE, csv: rowsToCsv(indOp, { attributes: true, parent: false }) },
    { meta: NBS_SOURCE, csv: rowsToCsv(nbs.rows, { attributes: true, parent: false }) },
  ];
  const entries: ManifestEntry[] = [];
  for (const { meta, csv } of outputs) {
    const packed = gzipDeterministic(Buffer.from(csv, 'utf8'));
    writeFileSync(join(args.saida, meta.arquivo), packed);
    entries.push(buildManifestEntry(meta, packed));
  }
  writeFileSync(args.bloco, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');

  const summary: Record<string, unknown> = {
    tabelas: entries.map((entry) => ({ tipo: entry.tipo, linhas: entry.linhas, sha256: entry.sha256 })),
    nbs_sem_descricao_excluidas: nbs.excluded,
    nbs_com_correlacao: correlation.byNbs.size,
    itens_lc116_sem_correlacao: correlation.itemsWithoutCorrelation,
  };
  if (args.f2) {
    const text = gunzipSync(readFileSync(args.f2)).toString('utf8');
    const table = parseFiscalReferenceCsvTable(text, 'cclasstrib.csv.gz da F2', { allowOptionalColumns: true });
    const f2Rows = table.rows.map(([code = '', description = '', validFrom = '', validTo = '']) => ({ code, description, validFrom, validTo }));
    const divergences = diffCClassTrib(f2Rows, cclass);
    if (args.divergencias) writeFileSync(args.divergencias, renderDivergenceTsv(divergences), 'utf8');
    const count = (situacao: DivergenceSituation): number => divergences.filter((item) => item.situacao === situacao).length;
    summary.divergencias = { so_na_f2: count('so_na_f2'), so_na_oficial: count('so_na_oficial'), descricao_diferente: count('descricao_diferente'), descricao_igual: count('descricao_igual') };
  }
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
