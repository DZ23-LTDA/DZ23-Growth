import { IMPORT_LIMITS, ImportError } from '../import.types.js';

import type { ParsedSheet, SheetRow } from '../import.types.js';

/**
 * F2-E1: CSV enviado pelo usuário. Codificação detectada (UTF-8 com ou sem BOM, UTF-16 com BOM —
 * "Texto Unicode" do Excel — e Windows-1252, a do Excel brasileiro); separador detectado no
 * cabeçalho (`;`, `,` ou tabulação, fora de aspas). Aspas no padrão RFC 4180 (aspas dobradas,
 * quebra de linha dentro da célula); aspas no meio de célula sem aspas ficam como texto.
 * Tetos: linhas, colunas e tamanho da célula (IMPORT_LIMITS). Nada é interpretado: tudo é texto.
 */
export type DecodedText = { text: string; encoding: 'utf-8' | 'windows-1252' | 'utf-16le' | 'utf-16be' };

export function decodeSpreadsheetText(buffer: Buffer): DecodedText {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buffer.subarray(2)), encoding: 'utf-16le' };
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buffer.subarray(2)), encoding: 'utf-16be' };
  }
  const body = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? buffer.subarray(3) : buffer;
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(body), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('windows-1252').decode(body), encoding: 'windows-1252' };
  }
}

type Delimiter = ';' | ',' | '\t';

/** Separador do cabeçalho (primeiro registro), contando fora de aspas; empate: `;` (Excel brasileiro). */
function detectDelimiter(text: string): Delimiter {
  const counts: Record<Delimiter, number> = { ';': 0, ',': 0, '\t': 0 };
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '\n' || char === '\r')) {
      if (counts[';'] + counts[','] + counts['\t'] > 0) break;
    } else if (!quoted && (char === ';' || char === ',' || char === '\t')) counts[char] += 1;
  }
  if (counts['\t'] > counts[';'] && counts['\t'] > counts[',']) return '\t';
  return counts[','] > counts[';'] ? ',' : ';';
}

export function parseCsv(text: string): ParsedSheet {
  const delimiter = detectDelimiter(text);
  const rows: SheetRow[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let quotedCell = false;
  let recordNumber = 1;
  let dataRows = 0;

  const pushCell = () => {
    if (cell.length > IMPORT_LIMITS.maxCellChars) throw new ImportError('IMPORT_CELL_TOO_LONG', undefined, { row: recordNumber });
    cells.push(quotedCell ? cell : cell.trim());
    if (cells.length > IMPORT_LIMITS.maxColumns) throw new ImportError('IMPORT_TOO_MANY_COLUMNS');
    cell = '';
    quotedCell = false;
  };
  const pushRecord = () => {
    pushCell();
    if (cells.some((value) => value.trim() !== '')) {
      if (rows.length > 0) dataRows += 1;
      if (dataRows > IMPORT_LIMITS.maxRows) throw new ImportError('IMPORT_TOO_MANY_ROWS');
      rows.push({ rowNumber: recordNumber, cells, formulaColumns: [] });
    }
    cells = [];
    recordNumber += 1;
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      if (cell.length > IMPORT_LIMITS.maxCellChars) throw new ImportError('IMPORT_CELL_TOO_LONG', undefined, { row: recordNumber });
      continue;
    }
    if (char === '"' && cell.trim() === '' && !quotedCell) {
      quoted = true;
      quotedCell = true;
      cell = '';
    } else if (char === delimiter) {
      pushCell();
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      pushRecord();
    } else if (quotedCell) {
      // Texto depois da aspa de fechamento ("abc"x): fica junto, como o Excel faz.
      cell += char;
    } else {
      cell += char;
      if (cell.length > IMPORT_LIMITS.maxCellChars) throw new ImportError('IMPORT_CELL_TOO_LONG', undefined, { row: recordNumber });
    }
  }
  if (quoted) {
    throw new ImportError('IMPORT_FILE_INVALID', `Aspas abertas sem fechar a partir da linha ${recordNumber}. Corrija a planilha (ou salve de novo pelo Excel) e envie de novo.`);
  }
  if (cell !== '' || cells.length > 0 || quotedCell) pushRecord();
  return { kind: 'csv', rows, delimiter };
}
