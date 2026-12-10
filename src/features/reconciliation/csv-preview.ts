import type { CsvMapping } from "./api";
import { parseMoneyInput } from "./format";

/**
 * F3-I3 — prévia do CSV do banco no navegador: só as primeiras linhas, para a pessoa ver se as colunas escolhidas dão a data, a
 * descrição e o valor certos ANTES de enviar. Quem lê o arquivo de verdade é o servidor; isto é só o espelho para conferir.
 */

export interface CsvPreview {
  headers: string[];
  rows: string[][];
  delimiter: ";" | "," | "\t";
}

export const CSV_PREVIEW_ROWS = 5;

function detectDelimiter(headerLine: string): CsvPreview["delimiter"] {
  const counts: Array<[CsvPreview["delimiter"], number]> = [
    [";", headerLine.split(";").length],
    [",", headerLine.split(",").length],
    ["\t", headerLine.split("\t").length],
  ];
  counts.sort((left, right) => right[1] - left[1]);
  return counts[0]![0];
}

/** Divide o texto em linhas de células respeitando aspas ("a;b" e "" dentro de aspas). */
function splitRows(text: string, delimiter: string, limit: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length && rows.length < limit; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { cell += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') {
      quoted = true;
    } else if (char === delimiter) {
      row.push(cell); cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(cell); cell = "";
      if (row.some((value) => value.trim() !== "")) rows.push(row);
      row = [];
    } else {
      cell += char;
    }
  }
  if (rows.length < limit && (cell !== "" || row.length > 0)) {
    row.push(cell);
    if (row.some((value) => value.trim() !== "")) rows.push(row);
  }
  return rows;
}

/** Cabeçalho e as primeiras linhas do CSV; `null` se não houver nem o cabeçalho com dados. */
export function parseCsvPreview(text: string): CsvPreview | null {
  const clean = text.replace(/^\uFEFF/u, "");
  const firstLine = clean.split(/\r?\n/u).find((line) => line.trim() !== "") ?? "";
  if (!firstLine) return null;
  const delimiter = detectDelimiter(firstLine);
  const rows = splitRows(clean, delimiter, CSV_PREVIEW_ROWS + 1);
  const [headers, ...body] = rows;
  if (!headers || headers.length < 2 || body.length === 0) return null;
  return { headers: headers.map((header) => header.trim()), rows: body, delimiter };
}

export interface MappingDraft {
  dateColumn: string;
  dateFormat: CsvMapping["dateFormat"];
  descriptionColumn: string;
  /** "valor" = uma coluna com sinal; "debito_credito" = duas colunas. */
  amountMode: "valor" | "debito_credito";
  amountColumn: string;
  debitColumn: string;
  creditColumn: string;
  decimal: CsvMapping["decimal"];
  documentColumn: string;
}

const find = (headers: readonly string[], pattern: RegExp): string => headers.find((header) => pattern.test(header)) ?? "";

/** Chuta as colunas pelo nome do cabeçalho (a pessoa confere e troca na tela). */
export function guessMapping(headers: readonly string[]): MappingDraft {
  const debit = find(headers, /d[eé]bito|sa[ií]da/iu);
  const credit = find(headers, /cr[eé]dito|entrada/iu);
  const amount = find(headers, /valor|amount|quantia/iu);
  return {
    dateColumn: find(headers, /data|date/iu),
    dateFormat: "DD/MM/AAAA",
    descriptionColumn: find(headers, /descri|hist[oó]rico|memo|lan[cç]amento|detalhe/iu),
    amountMode: !amount && debit && credit ? "debito_credito" : "valor",
    amountColumn: amount,
    debitColumn: debit,
    creditColumn: credit,
    decimal: ",",
    documentColumn: find(headers, /documento|cpf|cnpj/iu),
  };
}

/** O que enviar ao servidor, ou a pergunta que falta responder (mensagem em português). */
export function mappingFromDraft(draft: MappingDraft): { mapping: CsvMapping } | { problem: string } {
  if (!draft.dateColumn) return { problem: "Escolha a coluna da data." };
  if (!draft.descriptionColumn) return { problem: "Escolha a coluna da descrição." };
  if (draft.amountMode === "valor" && !draft.amountColumn) return { problem: "Escolha a coluna do valor." };
  if (draft.amountMode === "debito_credito" && (!draft.debitColumn || !draft.creditColumn)) return { problem: "Escolha as colunas de débito e de crédito." };
  return {
    mapping: {
      dateColumn: draft.dateColumn,
      dateFormat: draft.dateFormat,
      descriptionColumn: draft.descriptionColumn,
      decimal: draft.decimal,
      ...(draft.amountMode === "valor" ? { amountColumn: draft.amountColumn } : { debitColumn: draft.debitColumn, creditColumn: draft.creditColumn }),
      ...(draft.documentColumn ? { documentColumn: draft.documentColumn } : {}),
    },
  };
}

export interface PreviewRow {
  /** Data lida (AAAA-MM-DD) ou `null` se a coluna escolhida não é uma data nesse formato. */
  date: string | null;
  description: string;
  /** Centavos com sinal ou `null`. */
  amountCents: number | null;
}

function readDate(text: string, format: CsvMapping["dateFormat"]): string | null {
  const value = text.trim();
  const match = format === "DD/MM/AAAA" ? /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(value) : /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) return null;
  const [year, month, day] = format === "DD/MM/AAAA" ? [match[3]!, match[2]!, match[1]!] : [match[1]!, match[2]!, match[3]!];
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return null;
  return `${year}-${month}-${day}`;
}

function readAmount(text: string, decimal: CsvMapping["decimal"]): number | null {
  const value = text.trim();
  if (value === "") return null;
  return parseMoneyInput(decimal === "," ? value : value.replaceAll(",", ""));
}

/** Lê uma linha da prévia com o mapeamento escolhido (débito sai negativo; crédito entra positivo). */
export function interpretRow(row: readonly string[], headers: readonly string[], draft: MappingDraft): PreviewRow {
  const cell = (column: string) => (column ? row[headers.indexOf(column)] ?? "" : "");
  let amountCents: number | null;
  if (draft.amountMode === "valor") {
    amountCents = readAmount(cell(draft.amountColumn), draft.decimal);
  } else {
    const debit = readAmount(cell(draft.debitColumn), draft.decimal);
    const credit = readAmount(cell(draft.creditColumn), draft.decimal);
    amountCents = credit !== null && credit !== 0 ? Math.abs(credit) : debit !== null ? -Math.abs(debit) : null;
  }
  return { date: readDate(cell(draft.dateColumn), draft.dateFormat), description: cell(draft.descriptionColumn).trim(), amountCents };
}
