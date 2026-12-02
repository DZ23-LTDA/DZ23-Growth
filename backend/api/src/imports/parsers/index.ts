import { IMPORT_LIMITS, ImportError } from '../import.types.js';
import { decodeSpreadsheetText, parseCsv } from './csv.js';
import { parseXlsx } from './xlsx.js';

import type { ParsedSheet } from '../import.types.js';

/**
 * F2-E1: decide o tipo pelo CONTEÚDO (nunca pela extensão nem pelo Content-Type enviado):
 * começo de ZIP → XLSX; .xls antigo (OLE), PDF e binário → recusados; o resto, se for texto, CSV.
 */
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function startsWith(buffer: Buffer, bytes: readonly number[]): boolean {
  return buffer.length >= bytes.length && bytes.every((byte, index) => buffer[index] === byte);
}

function looksBinary(buffer: Buffer): boolean {
  const utf16 = startsWith(buffer, [0xff, 0xfe]) || startsWith(buffer, [0xfe, 0xff]);
  if (utf16) return false;
  return buffer.subarray(0, 8192).includes(0);
}

export function parseSpreadsheet(buffer: Buffer): ParsedSheet {
  if (buffer.length > IMPORT_LIMITS.maxFileBytes) throw new ImportError('IMPORT_FILE_TOO_LARGE');
  if (buffer.length === 0) throw new ImportError('IMPORT_FILE_EMPTY');
  let sheet: ParsedSheet;
  if (startsWith(buffer, [0x50, 0x4b, 0x03, 0x04])) {
    sheet = parseXlsx(buffer);
  } else if (startsWith(buffer, OLE)) {
    throw new ImportError('IMPORT_FILE_TYPE_UNSUPPORTED', 'Arquivo .xls (formato antigo do Excel) não é aceito. Abra no Excel e salve como .xlsx ou .csv.');
  } else if (startsWith(buffer, [0x25, 0x50, 0x44, 0x46]) || looksBinary(buffer)) {
    throw new ImportError('IMPORT_FILE_TYPE_UNSUPPORTED');
  } else {
    const decoded = decodeSpreadsheetText(buffer);
    sheet = { ...parseCsv(decoded.text), encoding: decoded.encoding };
  }
  if (sheet.rows.length === 0) throw new ImportError('IMPORT_FILE_EMPTY');
  return sheet;
}

export { decodeSpreadsheetText, parseCsv, parseXlsx };
