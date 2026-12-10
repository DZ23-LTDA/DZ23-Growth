/**
 * F3-I5 — exportar a tabela do relatório em CSV para o Excel em português: separador `;`, vírgula decimal, linhas CRLF e
 * BOM (acentos certos). `number` é dinheiro em centavos inteiros e sai em reais exatos ("1058,27"); `string` é texto.
 * Texto que começa com = + - @ vira texto na planilha (apóstrofo na frente) para nunca ser lido como fórmula.
 */
export type CsvCell = string | number | null;

const NUMERIC_TEXT = /^-?\d+(?:[.,]\d+)?%?$/u;
const FORMULA_START = /^[=+\-@\t\r]/u;

function centsToReais(cents: number): string {
  const value = Math.round(cents);
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  return `${sign}${Math.trunc(abs / 100)},${String(abs % 100).padStart(2, "0")}`;
}

function escapeCell(cell: CsvCell): string {
  if (cell === null) return "";
  if (typeof cell === "number") return centsToReais(cell);
  const safe = FORMULA_START.test(cell) && !NUMERIC_TEXT.test(cell) ? `'${cell}` : cell;
  return /[;"\r\n]/u.test(safe) ? `"${safe.replace(/"/gu, '""')}"` : safe;
}

export function toCsv(rows: readonly (readonly CsvCell[])[]): string {
  return `\uFEFF${rows.map((row) => row.map(escapeCell).join(";")).join("\r\n")}\r\n`;
}

export const csvFileName = (report: string, from: string, to: string): string => `${report}_${from}_a_${to}.csv`;

/** Entrega o arquivo ao navegador (nada vai para o servidor). */
export function downloadCsv(fileName: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
