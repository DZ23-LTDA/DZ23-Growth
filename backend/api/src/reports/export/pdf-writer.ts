/**
 * F6-E2 (REQ-F6-015; ADR-0009 §2.8): o relatório em PDF, com a `pdf-lib`. Função pura: quem guarda, assina o hash e audita é
 * o `export.service.ts`.
 *
 * - A4 paisagem, Helvetica padrão (sem arquivo de fonte), cabeçalho da tabela repetido em cada página, rodapé com a página.
 * - Dinheiro, quantidade e percentual saem do inteiro (centavos, milésimos, pontos-base) pelos conversores da A5
 *   (`cells.ts`); aqui só entram o separador de milhar e o símbolo, em texto. Nenhum valor passa por ponto flutuante.
 * - Nada é cortado: número nunca quebra nem encolhe; texto longo quebra em linhas (e continua na página seguinte); tabela
 *   mais larga que a página é dividida em partes, com a primeira coluna repetida.
 * - Determinístico: as datas do arquivo são o `generatedAt`, o produtor é fixo e não há identificador aleatório; a mesma
 *   entrada gera os mesmos bytes.
 * - A fonte padrão só cobre o WinAnsi (Windows-1252). O resto passa por `toWinAnsiText`: equivalente quando existe
 *   (`−` → `-`, `≥` → `>=`, `→` → `->`), letra sem o acento quando dá (`ā` → `a`), senão `?`.
 *
 * As medidas da página são inteiros em centésimos de ponto (1 pt = 100); o conteúdo começa com uma escala de 0,01.
 */
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';

import { METRIC_CATALOG } from '../catalog/index.js';
import { bpToPercentString, centsToDecimalString, dateToBrString, normalizeCell, qtyMilliToDecimalString, ReportExportError } from './cells.js';

import type { PDFFont } from 'pdf-lib';
import type { MetricUnit } from '../../../../shared/src/report-metric.types.js';
import type { ReconciliationLine } from '../types.js';
import type { ExportColumn, ExportColumnKind } from './cells.js';
import type { ExportDocument } from './export-files.js';

/** Um total do relatório. Com a chave de uma coluna, vai na linha "Total"; senão, na lista de totais com o rótulo. */
export interface PdfTotal {
  key: string;
  label: string;
  kind: ExportColumnKind;
  /** `null` = sem base ou restrito pelo acesso: sai "—", nunca zero. */
  value: number | null;
}

export interface PdfReportInput {
  title: string;
  /** Linhas abaixo do título (período, empresa, "gerado em"); a primeira se repete no alto das páginas seguintes. */
  subtitle: string[];
  columns: ExportColumn[];
  rows: Iterable<Record<string, unknown>>;
  totals: PdfTotal[];
  reconciliation: ReconciliationLine[];
  limitations: string[];
  /** Instante da geração (ISO 8601, UTC): vira a data de criação e de alteração do arquivo. */
  generatedAt: string;
  /** Texto do rodapé de todas as páginas (a DRE avisa que não é demonstração contábil). */
  footerNote?: string;
}

export const PDF_DRE_FOOTER = 'DRE gerencial — não é demonstração contábil';
const DEFAULT_FOOTER = 'Gerado pelo DZ23';
const PRODUCER = 'DZ23';
const EMPTY = '—';

/* ------------------------------------------------------------------------------------------------
 * Texto e células
 * ---------------------------------------------------------------------------------------------- */

/** Windows-1252 acima do Latin-1: caractere → byte. */
const CP1252_HIGH: ReadonlyMap<string, number> = new Map([
  ['€', 0x80], ['‚', 0x82], ['ƒ', 0x83], ['„', 0x84], ['…', 0x85], ['†', 0x86], ['‡', 0x87], ['ˆ', 0x88], ['‰', 0x89], ['Š', 0x8a], ['‹', 0x8b],
  ['Œ', 0x8c], ['Ž', 0x8e], ['‘', 0x91], ['’', 0x92], ['“', 0x93], ['”', 0x94], ['•', 0x95], ['–', 0x96], ['—', 0x97], ['˜', 0x98], ['™', 0x99],
  ['š', 0x9a], ['›', 0x9b], ['œ', 0x9c], ['ž', 0x9e], ['Ÿ', 0x9f],
]);

/** Equivalentes escritos dos símbolos que o relatório usa e a fonte não tem. */
const REPLACEMENTS: ReadonlyMap<string, string> = new Map([
  ['−', '-'], ['‐', '-'], ['‑', '-'], ['‒', '–'], ['―', '—'], ['≥', '>='], ['≤', '<='], ['≠', '<>'], ['≈', '~'], ['→', '->'], ['←', '<-'],
  ['Σ', 'Soma'], ['∑', 'Soma'], ['′', "'"], ['″', '"'],
]);

/** Byte do caractere no Windows-1252; `undefined` = a fonte não tem. */
function cp1252Byte(char: string): number | undefined {
  const code = char.codePointAt(0)!;
  if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa1 && code <= 0xff && code !== 0xad)) return code;
  return CP1252_HIGH.get(char);
}

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Mn}\uFE00-\uFE0F]/u;

/** Texto só com caracteres da fonte padrão. Espaços especiais viram espaço; controle e invisível somem; o resto vira `?`. */
export function toWinAnsiText(value: string): string {
  let out = '';
  for (const char of value.normalize('NFC')) {
    if (/\s/u.test(char)) out += ' ';
    else if (cp1252Byte(char) !== undefined) out += char;
    else if (REPLACEMENTS.has(char)) out += REPLACEMENTS.get(char)!;
    else if (!INVISIBLE.test(char)) {
      const plain = [...char.normalize('NFKD')].filter((part) => !/\p{Mn}/u.test(part));
      out += plain.length > 0 && plain.every((part) => cp1252Byte(part) !== undefined) ? plain.join('') : '?';
    }
  }
  return out;
}

/** Ponto de milhar num decimal já em texto ("-1234567,89" → "-1.234.567,89"). */
function groupThousands(decimal: string): string {
  const [whole = '', fraction] = decimal.split(',');
  const grouped = whole.replace(/\B(?=(?:\d{3})+$)/gu, '.');
  return fraction === undefined ? grouped : `${grouped},${fraction}`;
}

function money(cents: number): string {
  const text = groupThousands(centsToDecimalString(cents, ','));
  return text.startsWith('-') ? `-R$ ${text.slice(1)}` : `R$ ${text}`;
}

/** A célula como aparece no PDF, com o tipo conferido pela A5 (`normalizeCell`). `rowNumber` só entra na mensagem de erro. */
export function formatPdfCell(column: ExportColumn, raw: unknown, rowNumber: number): string {
  const cell = normalizeCell(column, raw, rowNumber);
  if (cell === null) return EMPTY;
  switch (cell.kind) {
    case 'texto':
      return cell.text;
    case 'centavos':
      return money(cell.value);
    case 'milesimos':
      return groupThousands(qtyMilliToDecimalString(cell.value, ','));
    case 'pontos_base':
      return `${groupThousands(bpToPercentString(cell.value, ','))}%`;
    case 'inteiro':
    case 'dias':
      return groupThousands(String(cell.value));
    case 'data':
      return dateToBrString(cell.date);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Do documento da D2 para o PDF
 * ---------------------------------------------------------------------------------------------- */

const METRICS = new Map(METRIC_CATALOG.map((metric) => [metric.key, metric]));
const KIND_OF_UNIT: Readonly<Record<MetricUnit, ExportColumnKind>> = {
  centavos: 'centavos', milesimos: 'milesimos', contagem: 'inteiro', pontos_base: 'pontos_base', dias: 'dias',
};

/** Totais dos relatórios da biblioteca que não são coluna nem métrica do catálogo. */
const EXTRA_TOTALS: ReadonlyMap<string, Pick<PdfTotal, 'label' | 'kind'>> = new Map([
  ['ticketMedioCents', { label: 'Ticket médio', kind: 'centavos' }],
  ['faturamentoVendasCents', { label: 'Faturamento (canal vendas)', kind: 'centavos' }],
  ['vendasVendas', { label: 'Quantidade de vendas (canal vendas)', kind: 'inteiro' }],
  ['faturamentoPdvCents', { label: 'Faturamento (canal PDV)', kind: 'centavos' }],
  ['vendasPdv', { label: 'Quantidade de vendas (canal PDV)', kind: 'inteiro' }],
  ['estoqueQuantidadeMilli', { label: 'Quantidade em estoque', kind: 'milesimos' }],
  ['estoqueValorCents', { label: 'Valor do estoque', kind: 'centavos' }],
]);

function kindOfKey(key: string): ExportColumnKind {
  if (key.endsWith('Cents')) return 'centavos';
  if (key.endsWith('Milli')) return 'milesimos';
  return key.endsWith('Bp') ? 'pontos_base' : 'inteiro';
}

function totalsOf(doc: ExportDocument, totals: Readonly<Record<string, number | null>>): PdfTotal[] {
  // Indicadores: cada linha já É o total do indicador; repetir a lista embaixo só duplicaria os números.
  if (doc.reportKey === 'indicadores') return [];
  return Object.entries(totals).map(([key, value]) => {
    const column = doc.columns.find((candidate) => candidate.key === key);
    if (column) return { key, label: column.label, kind: column.kind, value };
    const metric = METRICS.get(key);
    if (metric) return { key, label: metric.label, kind: KIND_OF_UNIT[metric.unit], value };
    const extra = EXTRA_TOTALS.get(key);
    // Total novo sem rótulo: aparece com a chave (melhor um rótulo técnico do que esconder um número do relatório).
    return { key, label: extra?.label ?? key, kind: extra?.kind ?? kindOfKey(key), value };
  });
}

/** "2026-12-21T15:00:00.000Z" → "21/12/2026 12:00" no fuso da empresa. */
function localInstant(iso: string, timeZone: string): string {
  const parts = new Map(new Intl.DateTimeFormat('pt-BR', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
  return `${parts.get('day')!}/${parts.get('month')!}/${parts.get('year')!} ${parts.get('hour')!}:${parts.get('minute')!}`;
}

/** "Compras" → "Relatório de compras". DRE, sigla no começo ("CMV") e relatório personalizado ficam com o próprio título. */
function pdfTitle(doc: ExportDocument): string {
  if (doc.reportKey === 'personalizado' || doc.reportKey === 'dre_gerencial' || !/^\p{Lu}\p{Ll}/u.test(doc.title)) return doc.title;
  return `Relatório de ${doc.title.slice(0, 1).toLocaleLowerCase('pt-BR')}${doc.title.slice(1)}`;
}

/** O documento da exportação (D2) como entrada do PDF. `companyName` ausente → a linha da empresa não sai. */
export function pdfInputOf(
  doc: ExportDocument & { totals?: Readonly<Record<string, number | null>> },
  context: { companyName?: string | null } = {},
): PdfReportInput {
  const period = `Período: ${dateToBrString(doc.period.from)} a ${dateToBrString(doc.period.to)}`;
  const company = context.companyName?.trim();
  return {
    title: pdfTitle(doc),
    subtitle: [
      company ? `${period} · Empresa: ${company}` : period,
      `Gerado em ${localInstant(doc.generatedAt, doc.timeZone)}; dados até ${localInstant(doc.dataAsOf, doc.timeZone)} (fuso da empresa: ${doc.timeZone})`,
      ...(doc.partial ? ['Parcial pelo seu acesso: parte dos dados não aparece para o seu perfil.'] : []),
      ...(doc.restricted.length > 0 ? [`Sem acesso pelo seu perfil: ${doc.restricted.map((key) => METRICS.get(key)?.label ?? key).join(', ')}.`] : []),
    ],
    columns: doc.columns,
    rows: doc.rows,
    totals: totalsOf(doc, doc.totals ?? {}),
    reconciliation: doc.reconciliation,
    limitations: doc.limitations,
    generatedAt: doc.generatedAt,
    ...(doc.reportKey === 'dre_gerencial' ? { footerNote: PDF_DRE_FOOTER } : {}),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Página (medidas em centésimos de ponto)
 * ---------------------------------------------------------------------------------------------- */

const PAGE_WIDTH = 84_189;
const PAGE_HEIGHT = 59_528;
const MARGIN = 3_600;
const USABLE = PAGE_WIDTH - 2 * MARGIN;
const BODY_BOTTOM = 4_800;
const FOOTER_BASELINE = 2_800;
const CELL_PADDING = 350;
const ROW_PADDING = 250;
/** Largura mínima de uma coluna de texto antes de dividir a tabela, e a que ela pede quando há espaço. */
const TEXT_MIN = 9_000;
const TEXT_WANTED = 30_000;
const BODY_SIZES = [800, 700] as const;
/** De quantas em quantas linhas a geração devolve a vez ao processo (a API não fica presa num arquivo grande). */
const YIELD_EVERY = 1_000;

const lineHeightOf = (size: number): number => size + (size >> 2);

/** Uma das duas fontes: largura e código de cada caractere, medidos uma vez. Sem kerning, como o texto é desenhado. */
class Face {
  private readonly widths = new Map<string, number>();

  constructor(readonly name: 'F1' | 'F2', readonly font: PDFFont) {}

  width(text: string, size: number): number {
    let units = 0;
    for (const char of text) {
      let width = this.widths.get(char);
      if (width === undefined) {
        width = Math.ceil(this.font.widthOfTextAtSize(char, 1_000));
        this.widths.set(char, width);
      }
      units += width;
    }
    return Math.ceil((units * size) / 1_000);
  }

  /** Quebra em linhas que cabem em `max`; palavra maior que a linha quebra por caractere. Nada é descartado. */
  wrap(value: string, size: number, max: number): string[] {
    const lines: string[] = [];
    for (const paragraph of value.split(/\r\n|\r|\n/u)) {
      let line = '';
      let lineWidth = 0;
      const space = this.width(' ', size);
      for (const word of toWinAnsiText(paragraph).split(' ').filter((part) => part !== '')) {
        const wordWidth = this.width(word, size);
        if (line !== '' && lineWidth + space + wordWidth <= max) {
          line += ` ${word}`;
          lineWidth += space + wordWidth;
          continue;
        }
        if (line !== '') lines.push(line);
        line = word;
        lineWidth = wordWidth;
        if (wordWidth <= max) continue;
        line = '';
        lineWidth = 0;
        for (const char of word) {
          const charWidth = this.width(char, size);
          if (line !== '' && lineWidth + charWidth > max) {
            lines.push(line);
            line = '';
            lineWidth = 0;
          }
          line += char;
          lineWidth += charWidth;
        }
      }
      lines.push(line);
    }
    return lines;
  }

  longestWord(text: string, size: number): number {
    return Math.max(0, ...toWinAnsiText(text).split(' ').map((word) => this.width(word, size)));
  }
}

const hexOf = (text: string): string => [...text].map((char) => cp1252Byte(char)!.toString(16).padStart(2, '0')).join('');

/** As páginas em construção: cada uma é a lista de operadores do seu conteúdo. */
class Canvas {
  readonly pages: string[][] = [];
  y = 0;

  constructor(private readonly regular: Face, private readonly running: string) {
    this.addPage();
  }

  addPage(): void {
    this.pages.push([]);
    this.y = PAGE_HEIGHT - MARGIN;
    if (this.pages.length === 1) return;
    this.paragraph(this.running, this.regular, 700);
    this.y -= 500;
  }

  room(): number {
    return this.y - BODY_BOTTOM;
  }

  ensure(height: number): void {
    if (this.room() < height) this.addPage();
  }

  text(text: string, face: Face, size: number, x: number, baseline: number, page = this.pages.length - 1): void {
    if (text === '') return;
    this.pages[page]!.push(`BT /${face.name} ${String(size)} Tf ${String(x)} ${String(baseline)} Td <${hexOf(text)}> Tj ET`);
  }

  /** Retângulo cheio em tom de cinza ("0.9" claro). */
  fill(x: number, y: number, width: number, height: number, gray: string): void {
    this.pages.at(-1)!.push(`${gray} g ${String(x)} ${String(y)} ${String(width)} ${String(height)} re f 0 g`);
  }

  /** Texto na largura útil, quebrando linha e página. */
  paragraph(text: string, face: Face, size: number, indent = 0): void {
    const height = lineHeightOf(size);
    for (const line of face.wrap(text, size, USABLE - indent)) {
      if (this.pages.length === 0 || (this.room() < height && this.pages.at(-1)!.length > 0)) this.addPage();
      this.text(line, face, size, MARGIN + indent, this.y - size);
      this.y -= height;
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * Tabela
 * ---------------------------------------------------------------------------------------------- */

type TableColumn = { label: string; right: boolean; cells: string[]; total: string | null; min: number; wanted: number };
type Placed = { column: TableColumn; x: number; width: number };

const isNumeric = (kind: ExportColumnKind): boolean => kind !== 'texto' && kind !== 'data';

/** Larguras: número e data pedem o maior valor inteiro (nunca quebram); texto pede entre o mínimo e o desejado. */
function measure(columns: TableColumn[], kinds: ExportColumnKind[], size: number, regular: Face, bold: Face): void {
  columns.forEach((column, index) => {
    let natural = column.total === null ? 0 : bold.width(toWinAnsiText(column.total), size);
    for (const cell of column.cells) natural = Math.max(natural, regular.width(toWinAnsiText(cell), size));
    const header = Math.min(bold.longestWord(column.label, size), TEXT_MIN);
    const padding = 2 * CELL_PADDING;
    if (kinds[index] === 'texto') {
      column.min = Math.max(header, Math.min(natural, TEXT_MIN)) + padding;
      column.wanted = Math.max(column.min, Math.min(natural, TEXT_WANTED) + padding);
    } else {
      column.min = Math.max(header, natural) + padding;
      column.wanted = column.min;
    }
  });
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/** Divide as colunas em partes que cabem na página; a primeira coluna se repete em cada parte. */
function bandsOf(columns: TableColumn[]): TableColumn[][] {
  if (sum(columns.map((column) => column.min)) <= USABLE) return [columns];
  const [first, ...others] = columns;
  const bands: TableColumn[][] = [];
  let band: TableColumn[] = [first!];
  for (const column of others) {
    if (band.length > 1 && sum(band.map((item) => item.min)) + column.min > USABLE) {
      bands.push(band);
      band = [first!];
    }
    band.push(column);
  }
  return [...bands, band];
}

/** Distribui a largura da página: primeiro o que o texto deseja, depois a sobra por igual. */
function place(band: TableColumn[]): Placed[] {
  let spare = USABLE - sum(band.map((column) => column.min));
  const missing = sum(band.map((column) => column.wanted - column.min));
  const granted = Math.min(spare, missing);
  const widths = band.map((column) => column.min + (missing > 0 ? Math.floor((granted * (column.wanted - column.min)) / missing) : 0));
  spare = USABLE - sum(widths);
  const each = Math.floor(spare / band.length);
  let x = MARGIN;
  return band.map((column, index) => {
    const width = widths[index]! + each;
    const placed = { column, x, width };
    x += width;
    return placed;
  });
}

function drawCells(canvas: Canvas, placed: readonly Placed[], lines: readonly string[][], from: number, count: number, face: Face, size: number): void {
  const height = lineHeightOf(size);
  placed.forEach(({ column, x, width }, index) => {
    lines[index]!.slice(from, from + count).forEach((line, offset) => {
      const left = column.right ? x + width - CELL_PADDING - face.width(line, size) : x + CELL_PADDING;
      canvas.text(line, face, size, left, canvas.y - ROW_PADDING - size - offset * height);
    });
  });
}

const wrapCells = (placed: readonly Placed[], texts: readonly string[], face: Face, size: number): string[][] =>
  placed.map(({ width }, index) => face.wrap(texts[index]!, size, width - 2 * CELL_PADDING));

async function drawTable(canvas: Canvas, input: PdfReportInput, rowTotals: ReadonlyMap<string, PdfTotal>, regular: Face, bold: Face): Promise<void> {
  const kinds = input.columns.map((column) => column.kind);
  const columns: TableColumn[] = input.columns.map((column, index) => {
    const total = rowTotals.get(column.key);
    const totalText = index === 0 ? 'Total' : total ? formatPdfCell(column, total.value, 1) : '';
    return { label: column.label, right: isNumeric(column.kind), cells: [], total: rowTotals.size > 0 ? totalText : null, min: 0, wanted: 0 };
  });
  let rowCount = 0;
  for (const row of input.rows) {
    rowCount += 1;
    input.columns.forEach((column, index) => columns[index]!.cells.push(formatPdfCell(column, row[column.key], rowCount)));
  }
  if (columns.length === 0) return;

  let size: number = BODY_SIZES[0];
  let bands: TableColumn[][] = [];
  for (size of BODY_SIZES) {
    measure(columns, kinds, size, regular, bold);
    bands = bandsOf(columns);
    if (bands.length === 1) break;
  }
  const height = lineHeightOf(size);
  const rowHeight = (lineCount: number): number => lineCount * height + 2 * ROW_PADDING;

  for (const [bandIndex, band] of bands.entries()) {
    const placed = place(band);
    const header = wrapCells(placed, band.map((column) => column.label), bold, size);
    const headerHeight = rowHeight(Math.max(...header.map((lines) => lines.length)));
    const drawHeader = (): void => {
      canvas.fill(MARGIN, canvas.y - headerHeight, USABLE, headerHeight, '0.9');
      drawCells(canvas, placed, header, 0, Number.MAX_SAFE_INTEGER, bold, size);
      canvas.y -= headerHeight;
    };
    const drawRow = (texts: string[], face: Face): void => {
      const lines = wrapCells(placed, texts, face, size);
      const total = Math.max(...lines.map((cell) => cell.length));
      const nextPage = (): void => {
        canvas.addPage();
        drawHeader();
      };
      let from = 0;
      // Linha que não cabe no resto da página vai inteira para a próxima; maior que uma página, continua nas seguintes.
      if (canvas.room() < rowHeight(total) && canvas.room() < PAGE_HEIGHT - 2 * MARGIN - BODY_BOTTOM - headerHeight) nextPage();
      while (from < total) {
        const count = Math.min(total - from, Math.max(1, Math.floor((canvas.room() - 2 * ROW_PADDING) / height)));
        drawCells(canvas, placed, lines, from, count, face, size);
        canvas.y -= rowHeight(count);
        canvas.fill(MARGIN, canvas.y, USABLE, 30, '0.8');
        from += count;
        if (from < total) nextPage();
      }
    };

    if (bandIndex > 0) canvas.y -= 1_200;
    canvas.ensure(headerHeight + rowHeight(2) + 1_500);
    if (bands.length > 1) {
      canvas.paragraph(`Colunas: parte ${String(bandIndex + 1)} de ${String(bands.length)}`, bold, size);
      canvas.y -= 200;
    }
    drawHeader();
    for (let index = 0; index < rowCount; index += 1) {
      drawRow(band.map((column) => column.cells[index]!), regular);
      if ((index + 1) % YIELD_EVERY === 0) await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
    if (rowTotals.size > 0) drawRow(band.map((column) => column.total ?? ''), bold);
  }
  if (rowCount === 0) {
    canvas.y -= 300;
    canvas.paragraph('Nenhum registro no período.', regular, 900);
  }
}

/* ------------------------------------------------------------------------------------------------
 * O arquivo
 * ---------------------------------------------------------------------------------------------- */

const GENERATED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

export async function writePdf(input: PdfReportInput): Promise<Uint8Array> {
  const generatedAt = new Date(input.generatedAt);
  if (!GENERATED_AT.test(input.generatedAt) || Number.isNaN(generatedAt.getTime())) {
    throw new ReportExportError('REPORT_EXPORT_META_INVALID', 'A data de geração do PDF precisa estar em ISO UTC (AAAA-MM-DDThh:mm:ssZ).');
  }
  // `updateMetadata: false`: senão a pdf-lib grava a hora atual e o próprio nome no arquivo.
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.setTitle(input.title, { showInWindowTitleBar: true });
  pdf.setLanguage('pt-BR');
  pdf.setCreator(PRODUCER);
  pdf.setProducer(PRODUCER);
  pdf.setCreationDate(generatedAt);
  pdf.setModificationDate(generatedAt);
  const regular = new Face('F1', pdf.embedStandardFont(StandardFonts.Helvetica));
  const bold = new Face('F2', pdf.embedStandardFont(StandardFonts.HelveticaBold));

  const canvas = new Canvas(regular, [input.title, ...input.subtitle.slice(0, 1)].join(' · '));
  canvas.paragraph(input.title, bold, 1_600);
  canvas.y -= 200;
  for (const line of input.subtitle) canvas.paragraph(line, regular, 900);
  canvas.y -= 700;

  // A linha "Total" precisa da primeira coluna livre para o rótulo; sem isso, todos os totais vão para a lista.
  const [firstColumn] = input.columns;
  const labelFree = firstColumn !== undefined && !isNumeric(firstColumn.kind);
  const rowTotals = new Map(input.totals
    .filter((total) => labelFree && total.key !== firstColumn.key && input.columns.some((column) => column.key === total.key))
    .map((total) => [total.key, total]));
  await drawTable(canvas, input, rowTotals, regular, bold);

  const section = (title: string): void => {
    canvas.y -= 1_200;
    canvas.ensure(5_000);
    canvas.paragraph(title, bold, 1_000);
    canvas.y -= 200;
  };
  const listed = input.totals.filter((total) => !rowTotals.has(total.key));
  if (listed.length > 0) {
    section('Totais');
    for (const total of listed) canvas.paragraph(`${total.label}: ${formatPdfCell(total, total.value, 1)}`, regular, 900);
  }
  if (input.reconciliation.length > 0) {
    section('Conferência com a fonte');
    for (const line of input.reconciliation) {
      const diverges = line.differenceCents !== 0;
      canvas.ensure(3 * lineHeightOf(900));
      canvas.paragraph(line.label, regular, 900);
      canvas.paragraph(`Conferência: diferença ${money(line.differenceCents)} (relatório ${money(line.reportCents)}; fonte ${money(line.sourceCents)})`
        + `${diverges ? ' — DIVERGÊNCIA: avise o suporte' : ''}`, bold, 900, 800);
      canvas.paragraph(`Fonte: ${line.source}`, regular, 800, 800);
      canvas.y -= 300;
    }
  }
  if (input.limitations.length > 0) {
    section('Limitações');
    for (const text of input.limitations) canvas.paragraph(`• ${text}`, regular, 900);
  }

  const note = toWinAnsiText(input.footerNote ?? DEFAULT_FOOTER);
  canvas.pages.forEach((operators, index) => {
    const number = `Página ${String(index + 1)} de ${String(canvas.pages.length)}`;
    canvas.text(note, regular, 800, MARGIN, FOOTER_BASELINE, index);
    canvas.text(number, regular, 800, PAGE_WIDTH - MARGIN - regular.width(number, 800), FOOTER_BASELINE, index);
    const page = pdf.addPage([PAGE_WIDTH / 100, PAGE_HEIGHT / 100]);
    page.node.setFontDictionary(PDFName.of(regular.name), regular.font.ref);
    page.node.setFontDictionary(PDFName.of(bold.name), bold.font.ref);
    page.node.addContentStream(pdf.context.register(pdf.context.flateStream(['0.01 0 0 0.01 0 0 cm', ...operators].join('\n'))));
  });
  return pdf.save();
}
