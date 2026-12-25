/**
 * F6-A5: CSV de relatório que abre direto no Excel/LibreOffice em pt-BR.
 *
 * - UTF-8 com BOM, separador `;`, fim de linha CRLF (inclusive na última linha).
 * - Decimal com vírgula, sem separador de milhar; data `DD/MM/AAAA`; percentual em pontos-base vira
 *   número com duas casas (2000 → `20,00`).
 * - Proteção de fórmula SÓ em texto (`protectText`): número negativo sai `-1234,56`, sem aspa.
 * - Célula com `;`, aspas, CR ou LF vai entre aspas, com as aspas internas dobradas.
 * - Título e rodapé (opcionais) são texto protegido, uma célula por linha.
 */
import {
  bpToPercentString,
  centsToDecimalString,
  dateToBrString,
  normalizeCell,
  protectText,
  qtyMilliToDecimalString,
} from './cells.js';

import type { ExportColumn, NormalizedCell } from './cells.js';

export const REPORT_CSV_BOM = '\uFEFF';
export const REPORT_CSV_SEPARATOR = ';';
export const REPORT_CSV_LINE_END = '\r\n';

const needsQuotes = /[;"\r\n]/u;

function quoteIfNeeded(text: string): string {
  return needsQuotes.test(text) ? `"${text.replace(/"/gu, '""')}"` : text;
}

/** Texto livre (dado, rótulo, título, rodapé): protegido contra fórmula e citado se preciso. */
export function csvTextCell(value: string): string {
  return quoteIfNeeded(protectText(value));
}

function formatCell(cell: NormalizedCell): string {
  if (cell === null) return '';
  switch (cell.kind) {
    case 'texto':
      return csvTextCell(cell.text);
    case 'centavos':
      return centsToDecimalString(cell.value, ',');
    case 'milesimos':
      return qtyMilliToDecimalString(cell.value, ',');
    case 'pontos_base':
      return bpToPercentString(cell.value, ',');
    case 'inteiro':
    case 'dias':
      return String(cell.value);
    case 'data':
      return dateToBrString(cell.date);
  }
}

export function writeCsv(
  columns: ExportColumn[],
  rows: Iterable<Record<string, unknown>>,
  options?: { title?: string; footer?: string[] },
): string {
  const lines: string[] = [];
  if (options?.title !== undefined) lines.push(csvTextCell(options.title));
  lines.push(columns.map((column) => csvTextCell(column.label)).join(REPORT_CSV_SEPARATOR));
  let rowNumber = 0;
  for (const row of rows) {
    rowNumber += 1;
    lines.push(
      columns
        .map((column) => formatCell(normalizeCell(column, row[column.key], rowNumber)))
        .join(REPORT_CSV_SEPARATOR),
    );
  }
  for (const line of options?.footer ?? []) lines.push(csvTextCell(line));
  return `${REPORT_CSV_BOM}${lines.join(REPORT_CSV_LINE_END)}${REPORT_CSV_LINE_END}`;
}
