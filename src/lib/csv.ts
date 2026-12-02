const MAX_CSV_BYTES = 5 * 1024 * 1024;
export const MAX_CSV_ROWS = 5_000;

export function parseCsvFile(file: File): Promise<Record<string, string>[]> {
  if (file.size > MAX_CSV_BYTES) throw new Error("CSV_FILE_TOO_LARGE");
  return file.text().then(parseCsv);
}

export function parseCsv(value: string): Record<string, string>[] {
  const rows = parseRows(value.replace(/^\uFEFF/, ""));
  if (rows.length < 2) return [];
  if (rows.length - 1 > MAX_CSV_ROWS) throw new Error("CSV_TOO_MANY_ROWS");
  const headers = rows[0]!.map((header) => normalizeHeader(header));
  if (headers.some((header) => !header)) throw new Error("CSV_INVALID_HEADER");
  return rows.slice(1)
    .filter((row) => row.some((cell) => cell.trim()))
    .map((row) => Object.fromEntries(headers.map((header, index) => [header, row[index]?.trim() ?? ""])));
}

/** Texto CSV (; e CRLF, sem BOM) com proteção contra fórmula de planilha em cada célula. */
export function toCsvText(rows: Record<string, unknown>[]): string {
  const headers = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
  return [headers, ...rows.map((row) => headers.map((header) => scalar(row[header])))]
    .map((row) => row.map((cell) => escapeCell(neutralizeFormula(cell))).join(";"))
    .join("\r\n");
}

export function downloadCsv(filename: string, rows: Record<string, unknown>[]): void {
  if (!rows.length) throw new Error("CSV_EMPTY");
  const body = toCsvText(rows);
  const blob = new Blob(["\uFEFF", body], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function exportCsv(filename: string, rows: Record<string, unknown>[]): void {
  downloadCsv(filename.toLowerCase().endsWith(".csv") ? filename : `${filename}.csv`, rows);
}

function parseRows(value: string): string[][] {
  const delimiter = detectDelimiter(value);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (char === '"') {
      if (quoted && value[index + 1] === '"') { cell += '"'; index += 1; }
      else quoted = !quoted;
    } else if (char === delimiter && !quoted) {
      row.push(cell); cell = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && value[index + 1] === "\n") index += 1;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += char;
  }
  if (quoted) throw new Error("CSV_UNCLOSED_QUOTE");
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function detectDelimiter(value: string): ";" | "," {
  const firstLine = value.split(/\r?\n/, 1)[0] ?? "";
  return (firstLine.match(/;/g)?.length ?? 0) >= (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
}

function normalizeHeader(value: string): string {
  return value.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

function scalar(value: unknown): string {
  if (Array.isArray(value)) return value.join("|");
  if (typeof value === "boolean") return value ? "sim" : "não";
  return value == null ? "" : String(value);
}

/** F2-FIX5: célula que começa com = + - @ tab ou CR vira texto no Excel (apóstrofo), salvo número puro. */
function neutralizeFormula(value: string): string {
  if (!/^[=+\-@\t\r]/.test(value)) return value;
  if (/^-?\d+([.,]\d+)*$/.test(value)) return value;
  return `'${value}`;
}

function escapeCell(value: string): string {
  return /[;"\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}
