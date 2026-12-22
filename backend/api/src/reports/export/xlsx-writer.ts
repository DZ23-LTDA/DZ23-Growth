/**
 * F6-A5: XLSX mínimo (OOXML) escrito pelo próprio DZ23, sem dependência nova.
 *
 * - Números de verdade (`<v>`) com formato: centavos `#,##0.00`, pontos-base como fração `0.00%`,
 *   milésimos `#,##0.000`, data de negócio como número de série com `dd/mm/yyyy`, inteiro e dias
 *   no formato geral. Conversão por divisão inteira e resto (nada de ponto flutuante fracionário).
 * - Texto sempre em `inlineStr`, escapado por uma função única (`escapeXml`), sem caractere de
 *   controle inválido no XML. NENHUMA fórmula (`<f>`) é escrita: texto que começa com `=` continua
 *   texto na planilha, sem precisar da aspa simples do CSV.
 * - Nome de aba saneado (sem `\ / ? * [ ] :`, até 31 caracteres, sem repetição).
 * - Determinístico: mesma entrada → mesmos bytes (o ZIP usa data fixa; `generatedAt` vem de fora).
 */
import { normalizeCell, parseBusinessDate, ReportExportError, scaledIntegerToXlsxNumber } from './cells.js';
import { writeZip } from './zip-writer.js';

import type { ExportColumn, NormalizedCell } from './cells.js';

export interface XlsxSheet {
  name: string;
  columns: ExportColumn[];
  rows: Iterable<Record<string, unknown>>;
}

export interface XlsxMeta {
  title: string;
  generatedAt: string;
}

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';

const MAX_ROWS = 1_048_576;
const MAX_COLUMNS = 16_384;
const MAX_CELL_TEXT = 32_767;
const MAX_SHEET_NAME = 31;
const COLUMN_WIDTH = 18;

/** Índices de `cellXfs` em `styles.xml`. */
const STYLE = {
  geral: 0,
  centavos: 1,
  pontosBase: 2,
  milesimos: 3,
  data: 4,
  cabecalho: 5,
} as const;

/**
 * Única função de escape de XML do escritor: `& < > " '` viram entidades e caracteres proibidos no
 * XML 1.0 (controle fora TAB/LF/CR, U+FFFE, U+FFFF e surrogates soltos) são removidos.
 */
export function escapeXml(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x26) out += '&amp;';
    else if (code === 0x3c) out += '&lt;';
    else if (code === 0x3e) out += '&gt;';
    else if (code === 0x22) out += '&quot;';
    else if (code === 0x27) out += '&apos;';
    else if (code < 0x20) {
      if (code === 0x09 || code === 0x0a || code === 0x0d) out += value[i];
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i += 1;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // surrogate baixo solto: removido
    } else if (code === 0xfffe || code === 0xffff) {
      // não-caractere: removido
    } else {
      out += value[i];
    }
  }
  return out;
}

/** 0 → A, 25 → Z, 26 → AA. */
export function columnLetter(index: number): string {
  let n = index + 1;
  let letters = '';
  while (n > 0) {
    const rest = (n - 1) % 26;
    letters = String.fromCharCode(65 + rest) + letters;
    n = (n - 1 - rest) / 26;
  }
  return letters;
}

/** Nome de aba válido no Excel e único (comparação sem diferença de maiúsculas). */
export function sanitizeSheetName(name: string, taken: Set<string>): string {
  let base = '';
  for (const char of name) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f) continue;
    base += '\\/?*[]:'.includes(char) ? ' ' : char;
  }
  base = base.replace(/\s+/gu, ' ').trim().replace(/^'+|'+$/gu, '').trim();
  base = Array.from(base).slice(0, MAX_SHEET_NAME).join('').trimEnd();
  if (base === '') base = 'Planilha';
  let candidate = base;
  let counter = 2;
  while (taken.has(candidate.toLocaleLowerCase('pt-BR')) || candidate.toLocaleLowerCase('pt-BR') === 'history') {
    const suffix = ` (${String(counter)})`;
    candidate = `${Array.from(base).slice(0, MAX_SHEET_NAME - suffix.length).join('').trimEnd()}${suffix}`;
    counter += 1;
  }
  taken.add(candidate.toLocaleLowerCase('pt-BR'));
  return candidate;
}

const DAY_MS = 86_400_000;
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);

/** Data de negócio → número de série do Excel (sistema 1900). */
export function businessDateToExcelSerial(value: string): number {
  const { year, month, day } = parseBusinessDate(value);
  const serial = (Date.UTC(year, month - 1, day) - EXCEL_EPOCH_MS) / DAY_MS;
  // O Excel conta 29/02/1900 (que não existe): antes de 01/03/1900 a série é um dia menor.
  return serial < 61 ? serial - 1 : serial;
}

function textCell(ref: string, text: string, style?: number): string {
  if (text.length > MAX_CELL_TEXT) {
    throw new ReportExportError(
      'REPORT_EXPORT_TOO_LARGE',
      `A célula ${ref} tem mais de ${String(MAX_CELL_TEXT)} caracteres, o limite da planilha. Exporte em CSV.`,
      413,
    );
  }
  const s = style === undefined ? '' : ` s="${String(style)}"`;
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

function numberCell(ref: string, value: string, style: number): string {
  const s = style === STYLE.geral ? '' : ` s="${String(style)}"`;
  return `<c r="${ref}"${s}><v>${value}</v></c>`;
}

function dataCell(ref: string, cell: NormalizedCell): string {
  if (cell === null) return '';
  switch (cell.kind) {
    case 'texto':
      return textCell(ref, cell.text);
    case 'centavos':
      return numberCell(ref, scaledIntegerToXlsxNumber(cell.value, 2, true, 'dinheiro'), STYLE.centavos);
    case 'milesimos':
      return numberCell(ref, scaledIntegerToXlsxNumber(cell.value, 3, false, 'quantidade'), STYLE.milesimos);
    case 'pontos_base':
      // 1 bp = 0,0001: a fração do percentual tem 4 casas (2000 bp → 0,2 → "20,00%").
      return numberCell(ref, scaledIntegerToXlsxNumber(cell.value, 4, false, 'percentual'), STYLE.pontosBase);
    case 'inteiro':
    case 'dias':
      return numberCell(ref, String(cell.value), STYLE.geral);
    case 'data':
      return numberCell(ref, String(businessDateToExcelSerial(cell.date)), STYLE.data);
  }
}

function tooManyRows(): ReportExportError {
  return new ReportExportError(
    'REPORT_EXPORT_TOO_LARGE',
    'A planilha passou do limite de linhas do Excel. Exporte um período menor ou em CSV.',
    413,
  );
}

function sheetXml(sheet: XlsxSheet): string {
  if (sheet.columns.length > MAX_COLUMNS) throw tooManyRows();
  const letters = sheet.columns.map((_, index) => columnLetter(index));
  const parts: string[] = [
    XML_DECLARATION,
    `<worksheet xmlns="${NS_MAIN}">`,
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>',
    '<sheetFormatPr defaultRowHeight="15"/>',
    // largura fixa (determinística) para a data e o dinheiro não virarem "####" ao abrir
    sheet.columns.length > 0
      ? `<cols><col min="1" max="${String(sheet.columns.length)}" width="${String(COLUMN_WIDTH)}" customWidth="1"/></cols>`
      : '',
    '<sheetData>',
    '<row r="1">',
  ];
  sheet.columns.forEach((column, index) => parts.push(textCell(`${letters[index]!}1`, column.label, STYLE.cabecalho)));
  parts.push('</row>');
  let dataRow = 0;
  for (const row of sheet.rows) {
    dataRow += 1;
    const excelRow = dataRow + 1;
    if (excelRow > MAX_ROWS) throw tooManyRows();
    const r = String(excelRow);
    parts.push(`<row r="${r}">`);
    sheet.columns.forEach((column, index) => {
      parts.push(dataCell(`${letters[index]!}${r}`, normalizeCell(column, row[column.key], dataRow)));
    });
    parts.push('</row>');
  }
  parts.push('</sheetData></worksheet>');
  return parts.join('');
}

const STYLES_XML = [
  XML_DECLARATION,
  `<styleSheet xmlns="${NS_MAIN}">`,
  '<numFmts count="4">',
  '<numFmt numFmtId="164" formatCode="#,##0.00"/>',
  '<numFmt numFmtId="165" formatCode="0.00%"/>',
  '<numFmt numFmtId="166" formatCode="#,##0.000"/>',
  '<numFmt numFmtId="167" formatCode="dd/mm/yyyy"/>',
  '</numFmts>',
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>',
  '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>',
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>',
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
  '<cellXfs count="6">',
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
  '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
  '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
  '<xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>',
  '</cellXfs>',
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
  '</styleSheet>',
].join('');

const GENERATED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

export function writeXlsx(sheets: XlsxSheet[], meta: XlsxMeta): Uint8Array {
  if (sheets.length === 0) {
    throw new ReportExportError('REPORT_EXPORT_META_INVALID', 'A planilha precisa de pelo menos uma aba.');
  }
  if (!GENERATED_AT.test(meta.generatedAt)) {
    throw new ReportExportError(
      'REPORT_EXPORT_META_INVALID',
      'A data de geração da planilha precisa estar em ISO UTC (AAAA-MM-DDThh:mm:ssZ).',
    );
  }
  const taken = new Set<string>();
  const names = sheets.map((sheet) => sanitizeSheetName(sheet.name, taken));
  const encoder = new TextEncoder();
  const sheetIds = sheets.map((_, index) => index + 1);

  const contentTypes = [
    XML_DECLARATION,
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    ...sheetIds.map(
      (id) =>
        `<Override PartName="/xl/worksheets/sheet${String(id)}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    ),
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '</Types>',
  ].join('');

  const rootRels = [
    XML_DECLARATION,
    `<Relationships xmlns="${NS_PKG_REL}">`,
    `<Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/>`,
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>',
    '</Relationships>',
  ].join('');

  const core = [
    XML_DECLARATION,
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    `<dc:title>${escapeXml(meta.title)}</dc:title>`,
    '<dc:creator>DZ23</dc:creator>',
    `<dcterms:created xsi:type="dcterms:W3CDTF">${meta.generatedAt}</dcterms:created>`,
    '</cp:coreProperties>',
  ].join('');

  const workbook = [
    XML_DECLARATION,
    `<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">`,
    '<sheets>',
    ...sheetIds.map(
      (id, index) => `<sheet name="${escapeXml(names[index]!)}" sheetId="${String(id)}" r:id="rId${String(id)}"/>`,
    ),
    '</sheets>',
    '</workbook>',
  ].join('');

  const workbookRels = [
    XML_DECLARATION,
    `<Relationships xmlns="${NS_PKG_REL}">`,
    ...sheetIds.map(
      (id) => `<Relationship Id="rId${String(id)}" Type="${NS_REL}/worksheet" Target="worksheets/sheet${String(id)}.xml"/>`,
    ),
    `<Relationship Id="rId${String(sheets.length + 1)}" Type="${NS_REL}/styles" Target="styles.xml"/>`,
    '</Relationships>',
  ].join('');

  return writeZip([
    { name: '[Content_Types].xml', data: encoder.encode(contentTypes) },
    { name: '_rels/.rels', data: encoder.encode(rootRels) },
    { name: 'docProps/core.xml', data: encoder.encode(core) },
    { name: 'xl/workbook.xml', data: encoder.encode(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(workbookRels) },
    { name: 'xl/styles.xml', data: encoder.encode(STYLES_XML) },
    ...sheets.map((sheet, index) => ({
      name: `xl/worksheets/sheet${String(index + 1)}.xml`,
      data: encoder.encode(sheetXml(sheet)),
    })),
  ]);
}
