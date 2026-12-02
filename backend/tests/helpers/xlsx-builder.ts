import { crc32, deflateRawSync } from 'node:zlib';

/*
 * F2-E1: monta planilhas .xlsx SINTÉTICAS para os testes da importação (ZIP + XML do Office Open
 * XML, só o mínimo que o Excel e o leitor da importação usam). Nada de dado real.
 */
export type XlsxCell = string | number | boolean | null | { formula: string; cached?: string };

export type XlsxOptions = {
  /** Textos em `xl/sharedStrings.xml` (padrão do Excel) em vez de texto embutido na célula. */
  sharedStrings?: boolean;
  /** Acrescenta `xl/vbaProject.bin` e o tipo de conteúdo de pasta com macro (.xlsm). */
  macro?: boolean;
  /** Bytes de espaço em branco acrescentados ao XML da planilha (para a "bomba" de descompressão). */
  sheetPaddingBytes?: number;
  /** Segunda aba (o leitor só lê a primeira). */
  secondSheet?: XlsxCell[][];
  /** Texto bruto no começo do XML da planilha (ex.: DOCTYPE com entidade). */
  sheetPrologue?: string;
  /** XML inteiro da 1ª aba (arquivo adulterado de propósito). */
  sheetXml?: string;
};

type ZipEntry = { name: string; data: Buffer };

function xml(text: string): string {
  return text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
}

function columnName(index: number): string {
  let name = '';
  let n = index + 1;
  while (n > 0) {
    const remainder = (n - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

function sheetXml(rows: XlsxCell[][], strings: string[] | null, options: XlsxOptions): string {
  const stringIndex = (value: string): number => {
    let at = strings!.indexOf(value);
    if (at < 0) {
      strings!.push(value);
      at = strings!.length - 1;
    }
    return at;
  };
  const body = rows.map((cells, rowIndex) => {
    const r = rowIndex + 1;
    const content = cells.map((cell, columnIndex) => {
      const ref = `${columnName(columnIndex)}${r}`;
      if (cell === null) return '';
      if (typeof cell === 'number') return `<c r="${ref}"><v>${cell}</v></c>`;
      if (typeof cell === 'boolean') return `<c r="${ref}" t="b"><v>${cell ? 1 : 0}</v></c>`;
      if (typeof cell === 'object') return `<c r="${ref}"><f>${xml(cell.formula)}</f><v>${xml(cell.cached ?? '')}</v></c>`;
      if (strings) return `<c r="${ref}" t="s"><v>${stringIndex(cell)}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t>${xml(cell)}</t></is></c>`;
    }).join('');
    return `<row r="${r}">${content}</row>`;
  }).join('');
  const padding = options.sheetPaddingBytes ? ' '.repeat(options.sheetPaddingBytes) : '';
  return `${options.sheetPrologue ?? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'}`
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<sheetData>${body}</sheetData>${padding}</worksheet>`;
}

export function buildXlsx(rows: XlsxCell[][], options: XlsxOptions = {}): Buffer {
  const strings = options.sharedStrings ? [] as string[] : null;
  const sheet1 = options.sheetXml ?? sheetXml(rows, strings, options);
  const sheet2 = options.secondSheet ? sheetXml(options.secondSheet, strings, {}) : null;
  const entries: ZipEntry[] = [];
  const add = (name: string, text: string) => entries.push({ name, data: Buffer.from(text, 'utf8') });
  add('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + `<Override PartName="/xl/workbook.xml" ContentType="${options.macro
      ? 'application/vnd.ms-excel.sheet.macroEnabled.main+xml'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'}"/>`
    + '</Types>');
  add('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  add('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
    + '<sheet name="Planilha1" sheetId="1" r:id="rId1"/>'
    + (sheet2 ? '<sheet name="Planilha2" sheetId="2" r:id="rId2"/>' : '')
    + '</sheets></workbook>');
  add('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + (sheet2 ? '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' : '')
    + '</Relationships>');
  add('xl/worksheets/sheet1.xml', sheet1);
  if (sheet2) add('xl/worksheets/sheet2.xml', sheet2);
  if (strings) {
    add('xl/sharedStrings.xml', '<?xml version="1.0" encoding="UTF-8"?>'
      + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">`
      + strings.map((value) => `<si><t xml:space="preserve">${xml(value)}</t></si>`).join('')
      + '</sst>');
  }
  if (options.macro) entries.push({ name: 'xl/vbaProject.bin', data: Buffer.from('macro sintética', 'utf8') });
  return zip(entries);
}

/** ZIP com DEFLATE (método 8), sem Zip64, sem criptografia. */
export function zip(entries: readonly ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const compressed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
