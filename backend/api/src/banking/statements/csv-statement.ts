import { isValidIsoDate } from '../../../../shared/src/recurrence.js';
import { STATEMENT_DESCRIPTION_MAX } from '../../../../shared/src/ofx.js';

import type { ParsedStatement, ParsedStatementLine } from '../../../../shared/src/ofx.js';

/**
 * F3-D1: extrato em CSV com mapeamento de colunas. Função pura (não grava nada).
 *
 * - Texto: UTF-8 (com ou sem BOM); se não for UTF-8 válido, Windows-1252 (o "Excel do banco").
 * - Separador: `;`, `,` ou tabulação, o que mais aparece no cabeçalho fora de aspas. Aspas do RFC
 *   4180 (`""` é uma aspa; quebra de linha dentro de aspas vira espaço na descrição).
 * - Colunas pelo nome do cabeçalho (sem diferença de maiúscula e de espaços nas pontas).
 * - Valor: coluna única com sinal (`amountColumn`) OU débito e crédito separados (`debitColumn` e/ou
 *   `creditColumn`): débito sempre sai (negativo, mesmo que venha com sinal), crédito sempre entra
 *   (crédito negativo é erro). Aceita "R$", milhar, parênteses (negativo) e sufixo D/C. Mais de 2
 *   casas → erro (nunca arredonda).
 * - Linha sem nenhum valor (ex.: "SALDO DO DIA") é pulada; linha toda vazia também.
 * Erro: `CsvStatementError` com o código, a linha física (1 = cabeçalho) e a próxima ação.
 */
export interface CsvStatementMapping {
  dateColumn: string;
  dateFormat: 'DD/MM/AAAA' | 'AAAA-MM-DD';
  descriptionColumn: string;
  amountColumn?: string | undefined;
  debitColumn?: string | undefined;
  creditColumn?: string | undefined;
  decimal: ',' | '.';
  documentColumn?: string | undefined;
}

export type CsvStatementErrorCode = 'CSV_INVALID' | 'CSV_MAPPING_INVALID';

export class CsvStatementError extends Error {
  constructor(readonly code: CsvStatementErrorCode, readonly line: number | null, message: string) {
    super(message);
    this.name = 'CsvStatementError';
  }
}

interface CsvRow {
  line: number;
  cells: string[];
}

export function parseCsvStatement(content: Buffer, mapping: CsvStatementMapping): ParsedStatement {
  const text = decodeCsv(content);
  const rows = readRows(text);
  const header = rows.find((row) => row.cells.some((cell) => cell.trim() !== ''));
  if (!header) throw new CsvStatementError('CSV_INVALID', 1, 'O arquivo CSV está vazio. Exporte o extrato de novo e confira se tem a linha de títulos.');
  const columns = header.cells.map(headerKey);
  const index = (label: string, column: string | undefined): number | null => {
    if (column === undefined) return null;
    const at = columns.indexOf(headerKey(column));
    if (at < 0) throw new CsvStatementError('CSV_MAPPING_INVALID', header.line, `A coluna "${column}" (${label}) não está no cabeçalho do arquivo. Confira o mapeamento.`);
    return at;
  };
  if (mapping.amountColumn !== undefined && (mapping.debitColumn !== undefined || mapping.creditColumn !== undefined)) {
    throw new CsvStatementError('CSV_MAPPING_INVALID', null, 'Escolha uma coluna de valor com sinal OU as colunas de débito e crédito, não as duas formas.');
  }
  if (mapping.amountColumn === undefined && mapping.debitColumn === undefined && mapping.creditColumn === undefined) {
    throw new CsvStatementError('CSV_MAPPING_INVALID', null, 'Escolha a coluna do valor (ou as colunas de débito e crédito).');
  }
  const at = {
    date: index('data', mapping.dateColumn)!,
    description: index('descrição', mapping.descriptionColumn)!,
    amount: index('valor', mapping.amountColumn),
    debit: index('débito', mapping.debitColumn),
    credit: index('crédito', mapping.creditColumn),
    document: index('documento', mapping.documentColumn),
  };

  const lines: ParsedStatementLine[] = [];
  for (const row of rows) {
    if (row.line <= header.line || row.cells.every((cell) => cell.trim() === '')) continue;
    const cell = (position: number | null) => (position === null ? '' : (row.cells[position] ?? '').trim());
    const amountCents = rowAmount(row.line, mapping.decimal, cell(at.amount), cell(at.debit), cell(at.credit), at.amount !== null);
    if (amountCents === null) continue;
    const description = cell(at.description).replace(/\s+/gu, ' ').trim();
    lines.push({
      postedOn: parseDate(cell(at.date), mapping.dateFormat, row.line),
      amountCents,
      description: (description || 'Lançamento sem descrição').slice(0, STATEMENT_DESCRIPTION_MAX),
      fitid: null,
      counterpartyName: null,
      counterpartyDocument: normalizeDocument(cell(at.document)),
      checkNumber: null,
    });
  }
  const dates = lines.map((line) => line.postedOn).sort();
  return {
    bankCode: null,
    branch: null,
    accountNumber: null,
    from: dates[0] ?? null,
    to: dates.at(-1) ?? null,
    ledgerBalanceCents: null,
    ledgerBalanceOn: null,
    lines,
  };
}

// --- texto ------------------------------------------------------------------------------------------

function decodeCsv(content: Buffer): string {
  if (!Buffer.isBuffer(content) || content.length === 0) throw new CsvStatementError('CSV_INVALID', 1, 'O arquivo CSV está vazio.');
  const bytes = content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf ? content.subarray(3) : content;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

function detectDelimiter(text: string): string {
  const firstLine = text.slice(0, Math.max(0, text.search(/\r?\n/u)) || text.length);
  let best = ';';
  let bestCount = -1;
  for (const candidate of [';', ',', '\t']) {
    let count = 0;
    let quoted = false;
    for (const char of firstLine) {
      if (char === '"') quoted = !quoted;
      else if (!quoted && char === candidate) count += 1;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

function readRows(text: string): CsvRow[] {
  const delimiter = detectDelimiter(text);
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  let quoteLine = 1;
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
        if (char === '\n') line += 1;
        cell += char === '\r' || char === '\n' ? ' ' : char;
      }
      continue;
    }
    if (char === '"' && cell.trim() === '') {
      quoted = true;
      quoteLine = line;
      cell = '';
    } else if (char === delimiter) {
      cells.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      cells.push(cell);
      rows.push({ line: rowLine, cells });
      cells = [];
      cell = '';
      line += 1;
      rowLine = line;
    } else {
      cell += char;
    }
  }
  if (quoted) throw new CsvStatementError('CSV_INVALID', quoteLine, 'Há aspas abertas que não fecham. Abra o arquivo numa planilha e salve de novo como CSV.');
  if (cell !== '' || cells.length > 0) {
    cells.push(cell);
    rows.push({ line: rowLine, cells });
  }
  return rows;
}

function headerKey(value: string): string {
  return value.replace(/^\uFEFF/u, '').trim().toLowerCase();
}

// --- valores ----------------------------------------------------------------------------------------

function parseDate(raw: string, format: CsvStatementMapping['dateFormat'], line: number): string {
  const match = format === 'DD/MM/AAAA' ? /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(raw) : /^(\d{4})-(\d{2})-(\d{2})$/u.exec(raw);
  const iso = match
    ? format === 'DD/MM/AAAA'
      ? `${match[3]}-${match[2]!.padStart(2, '0')}-${match[1]!.padStart(2, '0')}`
      : `${match[1]}-${match[2]}-${match[3]}`
    : '';
  if (!match || !isValidIsoDate(iso)) {
    throw new CsvStatementError('CSV_INVALID', line, `Linha ${line}: a data "${raw.slice(0, 20)}" não está no formato ${format}. Confira a coluna de data no mapeamento.`);
  }
  return iso;
}

/** Centavos da linha; `null` quando a linha não traz valor nenhum (linha de saldo, informativa). */
function rowAmount(line: number, decimal: ',' | '.', amount: string, debit: string, credit: string, single: boolean): number | null {
  if (single) return amount === '' ? null : parseMoney(amount, decimal, line);
  if (debit === '' && credit === '') return null;
  let total = 0;
  if (debit !== '') total -= Math.abs(parseMoney(debit, decimal, line));
  if (credit !== '') {
    const value = parseMoney(credit, decimal, line);
    if (value < 0) throw new CsvStatementError('CSV_INVALID', line, `Linha ${line}: o crédito "${credit.slice(0, 30)}" está negativo. Confira se as colunas de débito e crédito estão trocadas.`);
    total += value;
  }
  if (!Number.isSafeInteger(total)) throw new CsvStatementError('CSV_INVALID', line, `Linha ${line}: valor fora do limite.`);
  return total;
}

/** "1.234,56", "(R$ 1.234,56)", "9,90 D", "100,00 C", "-10.50" (com o separador decimal do mapeamento). */
function parseMoney(raw: string, decimal: ',' | '.', line: number): number {
  const invalid = () => new CsvStatementError('CSV_INVALID', line, `Linha ${line}: o valor "${raw.slice(0, 30)}" não é um valor em reais válido (até 2 casas, separador decimal "${decimal}").`);
  let text = raw.replace(/\s+/gu, '').toUpperCase();
  let negative = false;
  if (text.startsWith('(') && text.endsWith(')')) {
    negative = true;
    text = text.slice(1, -1);
  }
  if (/[DC]$/u.test(text)) {
    if (text.endsWith('D')) negative = !negative;
    text = text.slice(0, -1);
  }
  if (text.startsWith('-')) {
    negative = !negative;
    text = text.slice(1);
  } else if (text.startsWith('+')) {
    text = text.slice(1);
  }
  if (text.startsWith('R$')) text = text.slice(2);
  if (text.endsWith('-')) {
    negative = !negative;
    text = text.slice(0, -1);
  }
  const thousands = decimal === ',' ? '.' : ',';
  const pattern = decimal === ',' ? /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/u : /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/u;
  const match = pattern.exec(text);
  if (!match) throw invalid();
  const integer = match[1]!.split(thousands).join('');
  const cents = BigInt(integer) * 100n + BigInt((match[2] ?? '').padEnd(2, '0') || '0');
  const value = Number(negative ? -cents : cents);
  if (!Number.isSafeInteger(value)) throw invalid();
  return value;
}

/** CPF/CNPJ com ou sem máscara viram só dígitos; outro texto fica como veio (até 40). */
function normalizeDocument(raw: string): string | null {
  if (raw === '') return null;
  const digits = raw.replace(/\D/gu, '');
  if (digits.length === 11 || digits.length === 14) return digits;
  return raw.slice(0, 40);
}
