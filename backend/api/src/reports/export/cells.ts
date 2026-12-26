/**
 * F6-A5: células tipadas da exportação de relatórios (CSV e XLSX).
 *
 * - Os tipos de coluna repetem exatamente os nomes de `ColumnKind` da A3 (a B2 confere por teste de tipo).
 * - Dinheiro chega em centavos inteiros, quantidade em milésimos e percentual em pontos-base (ADR-0001).
 *   A conversão para texto decimal é por divisão inteira e resto: nenhum valor passa por ponto
 *   flutuante fracionário (nada de `cents / 100`, `toFixed` ou `Math.round`).
 * - Só inteiro seguro é aceito; fora disso → `REPORT_VALUE_UNSAFE` (o número sairia errado).
 * - A proteção contra injeção de fórmula vale SÓ para texto: número negativo continua número.
 */

import { reportTextLabel } from '../../../../shared/src/report-channel.js';
import { reportMonthLabel } from '../../../../shared/src/report-value-labels.js';
import { HiddenCell } from './hidden-cells.js';

export type ExportColumnKind = 'texto' | 'centavos' | 'milesimos' | 'inteiro' | 'pontos_base' | 'data' | 'mes' | 'dias';

export interface ExportColumn {
  key: string;
  label: string;
  kind: ExportColumnKind;
}

export type ReportExportErrorCode =
  | 'REPORT_VALUE_UNSAFE'
  | 'REPORT_EXPORT_CELL_TYPE'
  | 'REPORT_EXPORT_ZIP_ENTRY'
  | 'REPORT_EXPORT_TOO_LARGE'
  | 'REPORT_EXPORT_META_INVALID';

export class ReportExportError extends Error {
  constructor(
    readonly code: ReportExportErrorCode,
    message: string,
    readonly statusCode = 422,
  ) {
    super(message);
    this.name = 'ReportExportError';
  }
}

export type DecimalSeparator = ',' | '.';

function assertSafeInteger(value: number, what: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new ReportExportError(
      'REPORT_VALUE_UNSAFE',
      `O valor de ${what} não é um inteiro seguro e sairia errado no arquivo. Confira a fonte do relatório ou exporte um período menor.`,
    );
  }
}

/**
 * Inteiro escalado (`value` × 10^-`scale`) em texto decimal exato, com `scale` casas.
 * Divisão inteira pelo resto: `%` e a subtração são exatos para inteiros seguros.
 */
function scaledIntegerToDecimal(value: number, scale: number, decimalSeparator: DecimalSeparator, what: string): string {
  assertSafeInteger(value, what);
  const divisor = 10 ** scale;
  const negative = value < 0;
  const magnitude = negative ? -value : value;
  const fraction = magnitude % divisor;
  const whole = (magnitude - fraction) / divisor;
  const sign = negative ? '-' : '';
  return `${sign}${String(whole)}${decimalSeparator}${String(fraction).padStart(scale, '0')}`;
}

/** Centavos → "1234,56" (sem separador de milhar). */
export function centsToDecimalString(cents: number, decimalSeparator: DecimalSeparator): string {
  return scaledIntegerToDecimal(cents, 2, decimalSeparator, 'dinheiro');
}

/** Milésimos → "1,500". */
export function qtyMilliToDecimalString(qtyMilli: number, decimalSeparator: DecimalSeparator): string {
  return scaledIntegerToDecimal(qtyMilli, 3, decimalSeparator, 'quantidade');
}

/** Pontos-base → percentual com duas casas: 2000 → "20,00". */
export function bpToPercentString(bp: number, decimalSeparator: DecimalSeparator): string {
  return scaledIntegerToDecimal(bp, 2, decimalSeparator, 'percentual');
}

/** Ponto de milhar num decimal já em texto ("-1234567,89" → "-1.234.567,89"). */
export function groupThousands(decimal: string): string {
  const [whole = '', fraction] = decimal.split(',');
  const grouped = whole.replace(/\B(?=(?:\d{3})+$)/gu, '.');
  return fraction === undefined ? grouped : `${grouped},${fraction}`;
}

/** Percentual como a pessoa lê, igual ao da tela (`formatBp`): 123456 → "1.234,56 %". O único formato em texto dos arquivos. */
export function percentText(bp: number): string {
  return `${groupThousands(bpToPercentString(bp, ','))} %`;
}

/**
 * Número canônico para o XLSX (`<v>`): ponto decimal, sem zeros à direita na fração.
 * `scale` = casas do inteiro escalado (2 centavos, 3 milésimos, 4 pontos-base como fração).
 * Centavos mantêm as duas casas (mesma leitura do CSV); os demais tiram zeros à direita.
 */
export function scaledIntegerToXlsxNumber(value: number, scale: number, keepScale: boolean, what: string): string {
  const text = scaledIntegerToDecimal(value, scale, '.', what);
  if (keepScale) return text;
  const trimmed = text.replace(/0+$/u, '').replace(/\.$/u, '');
  return trimmed === '-0' ? '0' : trimmed;
}

/**
 * TAB ou CR no começo, ou um sinal de fórmula (= + - @, também os sinais largos ＝ ＋ － ＠) como primeiro caractere visível:
 * espaço, quebra de linha, BOM e outros invisíveis antes dele não escondem a fórmula (FIX-REV-C 1B-6).
 */
const formulaStart = /^(?:[\t\r]|[\s\p{C}]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20])/u;

/** Texto que a planilha poderia ler como fórmula ganha uma aspa simples na frente (vira texto). Só para texto: número não passa aqui. */
export function protectText(value: string): string {
  return formulaStart.test(value) ? `'${value}` : value;
}

const businessDate = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** Data de negócio `AAAA-MM-DD` validada (dia existe no calendário). Devolve ano, mês e dia. */
export function parseBusinessDate(value: string): { year: number; month: number; day: number } {
  const match = businessDate.exec(value);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (
      year >= 1900 &&
      probe.getUTCFullYear() === year &&
      probe.getUTCMonth() === month - 1 &&
      probe.getUTCDate() === day
    ) {
      return { year, month, day };
    }
  }
  throw new ReportExportError(
    'REPORT_EXPORT_CELL_TYPE',
    `A data "${value.slice(0, 40)}" não está no formato AAAA-MM-DD ou não existe no calendário.`,
  );
}

/** `AAAA-MM-DD` → `DD/MM/AAAA`. */
export function dateToBrString(value: string): string {
  const { year, month, day } = parseBusinessDate(value);
  return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${String(year)}`;
}

/** Instante ISO → "DD/MM/AAAA HH:MM" no fuso informado (o da empresa), igual nos três formatos do arquivo. */
export function localInstant(iso: string, timeZone: string): string {
  const parts = new Map(new Intl.DateTimeFormat('pt-BR', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
  return `${parts.get('day')!}/${parts.get('month')!}/${parts.get('year')!} ${parts.get('hour')!}:${parts.get('minute')!}`;
}

/** Valor normalizado de uma célula, já conferido contra o tipo da coluna. `null` = célula vazia. */
export type NormalizedCell =
  | { kind: 'texto'; text: string }
  | { kind: 'centavos' | 'milesimos' | 'inteiro' | 'pontos_base' | 'dias'; value: number }
  | { kind: 'data'; date: string }
  | null;

function cellTypeError(column: ExportColumn, rowNumber: number, expected: string): ReportExportError {
  return new ReportExportError(
    'REPORT_EXPORT_CELL_TYPE',
    `A coluna "${column.label}" da linha ${String(rowNumber)} deveria ter ${expected}. O relatório mandou outro tipo; avise o suporte.`,
  );
}

function toSafeIntegerCell(raw: unknown, column: ExportColumn, rowNumber: number): number {
  if (typeof raw === 'bigint') {
    if (raw > BigInt(Number.MAX_SAFE_INTEGER) || raw < BigInt(-Number.MAX_SAFE_INTEGER)) {
      throw new ReportExportError(
        'REPORT_VALUE_UNSAFE',
        `A coluna "${column.label}" da linha ${String(rowNumber)} tem um valor grande demais para a planilha sem perder precisão.`,
      );
    }
    return Number(raw);
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) {
      throw new ReportExportError(
        'REPORT_VALUE_UNSAFE',
        `A coluna "${column.label}" da linha ${String(rowNumber)} não tem um inteiro seguro e sairia errada no arquivo.`,
      );
    }
    return raw;
  }
  throw cellTypeError(column, rowNumber, 'um número inteiro');
}

/**
 * Confere e normaliza o valor de uma célula. `rowNumber` é a linha de dados (1 = primeira), usada
 * só na mensagem de erro. `null`/`undefined` → célula vazia.
 */
export function normalizeCell(column: ExportColumn, raw: unknown, rowNumber: number): NormalizedCell {
  if (raw === null || raw === undefined) return null;
  // F6-C7: contagem cega. O motivo sai como texto em qualquer tipo de coluna, nunca célula vazia nem número.
  if (raw instanceof HiddenCell) return { kind: 'texto', text: raw.text };
  switch (column.kind) {
    case 'texto':
      if (typeof raw !== 'string') throw cellTypeError(column, rowNumber, 'texto');
      return { kind: 'texto', text: reportTextLabel(column.key, raw) };
    case 'mes':
      // J2-D23: nos três arquivos o mês é texto MM/AAAA; a linha continua AAAA-MM.
      if (typeof raw !== 'string') throw cellTypeError(column, rowNumber, 'um mês AAAA-MM');
      return { kind: 'texto', text: reportMonthLabel(raw) };
    case 'data':
      if (typeof raw !== 'string') throw cellTypeError(column, rowNumber, 'uma data AAAA-MM-DD');
      parseBusinessDate(raw);
      return { kind: 'data', date: raw };
    case 'centavos':
    case 'milesimos':
    case 'inteiro':
    case 'pontos_base':
    case 'dias':
      return { kind: column.kind, value: toSafeIntegerCell(raw, column, rowNumber) };
    default: {
      const unknownKind: never = column.kind;
      throw new ReportExportError('REPORT_EXPORT_CELL_TYPE', `Tipo de coluna desconhecido: ${String(unknownKind)}.`);
    }
  }
}
