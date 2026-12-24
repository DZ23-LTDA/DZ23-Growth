import { Worker } from 'node:worker_threads';

import { isValidIsoDate } from '../../../../shared/src/recurrence.js';

import { STATEMENT_LIMITS, StatementError, isPdfContent } from './statement-import.service.js';
import type { PdfWorkerInput, PdfWorkerOutput } from './pdf-statement.worker.js';

/**
 * F3-PDF (REQ-F3-012, Plano §18.17): leitura DETERMINÍSTICA do extrato bancário em PDF de TEXTO.
 *
 * O PDF nunca é dado confiável: o que sai daqui vira um RASCUNHO que uma pessoa confere antes de qualquer linha
 * entrar no extrato (statement-pdf.service.ts). Nada de OCR (PDF escaneado é recusado) e nada de serviço externo.
 *
 * Leitura (biblioteca `unpdf` 3.0.0, MIT, sem dependência nativa; embute o pdf.js da Mozilla, Apache-2.0):
 *   - limites ANTES de abrir: até 5 MB e começar com `%PDF-`; depois de abrir: até 30 páginas e até 50 mil pedaços de
 *     texto. F3-FIX10: a leitura roda num worker_thread (pdf-statement.worker.ts) com prazo DURO de 20 s (o worker é
 *     terminado, mesmo preso num laço) e teto de memória (`maxWorkerHeapMb`); o event loop da API nunca roda o pdf.js;
 *   - nada do PDF é executado: `isEvalSupported: false` explícito e o pdf.js embutido não tem `eval` nem `new Function`,
 *     sem XFA, sem fontes do sistema nem do documento, sem decodificar imagem (só texto e posição), e o pdf.js não roda
 *     JavaScript de documento fora de um visualizador (o teste prova com uma ação de abertura em JavaScript);
 *   - mudo: verbosidade 0 (sem aviso no console com pedaço do extrato); o buffer recebido é copiado (o hash do
 *     arquivo continua valendo) e o documento é destruído no fim;
 *   - protegido por senha → STATEMENT_PDF_ENCRYPTED; sem texto (escaneado/foto) → STATEMENT_PDF_NO_TEXT; quebrado →
 *     STATEMENT_PDF_INVALID; páginas demais → STATEMENT_PDF_TOO_MANY_PAGES; prazo → STATEMENT_PDF_TIMEOUT; memória →
 *     STATEMENT_PDF_TOO_HEAVY.
 *
 * Tabela: os pedaços de texto viram LINHAS (mesma altura, tolerância 2 pt) e CÉLULAS (pedaços colados juntam). Três
 * leiautes comuns no Brasil (sem marca de banco; cada um cobre vários bancos que exportam assim):
 *   - `valor-cd`: Data | Histórico | Documento | Valor com C/D (ou "-") | Saldo;
 *   - `credito-debito`: Data | Lançamento | Dcto. | Crédito | Débito | Saldo — o lado sai da COLUNA do cabeçalho;
 *   - `agrupado-por-dia`: o dia é um título ("03 NOV 2026"), o lançamento traz "+ R$"/"- R$", saldo inicial e final.
 * Linha sem data e sem valor logo abaixo de um lançamento é continuação do histórico. "Saldo anterior/inicial" e
 * "Saldo/Saldo final" viram os saldos do extrato (não são lançamentos).
 *
 * Dinheiro em centavos BigInt (nada de ponto flutuante). Linha DUVIDOSA sai marcada com o motivo e nunca entra sem
 * decisão explícita na conferência:
 *   - `sinal_incerto`: valor sem C/D, sem "+/-" e fora das colunas de crédito/débito (tomado como positivo);
 *   - `data_fora_do_periodo`: data fora do período que o próprio PDF declara;
 *   - `saldo_da_linha_nao_bate`: o saldo impresso na linha ≠ saldo anterior + lançamentos;
 *   - `valor_ilegivel` (valor fica null; F3-FIX10: sempre que a célula do VALOR é ilegível, mesmo com o saldo legível),
 *     `data_ilegivel` (data fica null), `sem_descricao`.
 */
export const PDF_STATEMENT_LIMITS = Object.freeze({
  maxFileBytes: STATEMENT_LIMITS.maxFileBytes,
  maxPages: 30,
  maxTextItems: 50_000,
  maxMillis: 20_000,
  /** Teto de memória do worker que lê o PDF (heap \"old\" do V8, em MB). */
  maxWorkerHeapMb: 256,
  maxLines: 5_000,
  /** F3-FIX11: leituras de PDF ao mesmo tempo por processo (cada uma é um worker de até `maxWorkerHeapMb`). */
  maxConcurrentWorkers: 2,
  /** F3-FIX11: leituras esperando vaga por processo; além disso → STATEMENT_PDF_BUSY (503), sem abrir worker. */
  maxQueuedReads: 4,
  /** Lote 16 (Codex MÉDIO): tempo máximo esperando vaga na fila; venceu → STATEMENT_PDF_BUSY e a chamada sai da fila. */
  maxQueueWaitMillis: 15_000,
});

/**
 * F3-FIX11 (auditoria lote 15): semáforo de leituras de PDF por processo. `acquire` reserva a vaga (ou o lugar na fila)
 * na HORA da chamada; fila cheia → STATEMENT_PDF_BUSY sem abrir worker. A vaga volta sempre (sucesso, erro ou prazo),
 * pela função devolvida por `acquire`, que só libera uma vez. A espera na fila tem prazo próprio (`maxWaitMillis`): venceu →
 * STATEMENT_PDF_BUSY e a chamada sai da fila (não ocupa vaga depois).
 */
export interface PdfWorkerPool {
  acquire(): Promise<() => void>;
  stats(): { running: number; queued: number };
}

export function createPdfWorkerPool(limits: { maxConcurrent: number; maxQueued: number; maxWaitMillis?: number }): PdfWorkerPool {
  if (!Number.isInteger(limits.maxConcurrent) || limits.maxConcurrent < 1 || !Number.isInteger(limits.maxQueued) || limits.maxQueued < 0) {
    throw new Error('PDF_WORKER_POOL_INVALID');
  }
  const maxWaitMillis = limits.maxWaitMillis ?? PDF_STATEMENT_LIMITS.maxQueueWaitMillis;
  if (!Number.isFinite(maxWaitMillis) || maxWaitMillis <= 0) throw new Error('PDF_WORKER_POOL_INVALID');
  let running = 0;
  const waiting: Array<() => void> = [];
  const releaser = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    };
  };
  return {
    acquire() {
      if (running < limits.maxConcurrent) {
        running += 1;
        return Promise.resolve(releaser());
      }
      if (waiting.length >= limits.maxQueued) return Promise.reject(new StatementError('STATEMENT_PDF_BUSY'));
      // A vaga passa direto de quem sai para quem espera (running não muda).
      return new Promise((resolve, reject) => {
        const grant = () => {
          clearTimeout(timer);
          resolve(releaser());
        };
        const timer = setTimeout(() => {
          const index = waiting.indexOf(grant);
          if (index >= 0) waiting.splice(index, 1);
          reject(new StatementError('STATEMENT_PDF_BUSY'));
        }, maxWaitMillis);
        timer.unref?.();
        waiting.push(grant);
      });
    },
    stats: () => ({ running, queued: waiting.length }),
  };
}

const DEFAULT_PDF_WORKER_POOL = createPdfWorkerPool({ maxConcurrent: PDF_STATEMENT_LIMITS.maxConcurrentWorkers, maxQueued: PDF_STATEMENT_LIMITS.maxQueuedReads });

export const PDF_STATEMENT_LAYOUTS = ['valor-cd', 'credito-debito', 'agrupado-por-dia'] as const;
export type PdfStatementLayout = (typeof PDF_STATEMENT_LAYOUTS)[number];

export const PDF_LINE_REASONS = ['sinal_incerto', 'data_fora_do_periodo', 'saldo_da_linha_nao_bate', 'valor_ilegivel', 'data_ilegivel', 'sem_descricao'] as const;
export type PdfLineReason = (typeof PDF_LINE_REASONS)[number];

export interface PdfTextCell {
  x: number;
  right: number;
  text: string;
}

export interface PdfTextRow {
  page: number;
  y: number;
  cells: PdfTextCell[];
}

export interface PdfExtractedLine {
  /** Ordem da linha no extrato (1, 2, …). */
  lineNo: number;
  postedOn: string | null;
  amountCents: bigint | null;
  description: string;
  document: string | null;
  balanceAfterCents: bigint | null;
  reasons: PdfLineReason[];
}

export interface PdfExtractedStatement {
  layout: PdfStatementLayout;
  pageCount: number;
  /** Período que o próprio PDF declara (null quando não declara). */
  periodFrom: string | null;
  periodTo: string | null;
  openingBalanceCents: bigint | null;
  closingBalanceCents: bigint | null;
  lines: PdfExtractedLine[];
  /** Lançamentos de valor zero (informativos) que não entram. */
  skippedZeroLines: number;
}

export const PDF_DESCRIPTION_MAX = 500;
const PDF_DOCUMENT_MAX = 40;
const NO_DESCRIPTION = 'Lançamento sem descrição';

/** Soma das linhas e diferença para (saldo final − saldo inicial). Sem um dos saldos, não há diferença (null). */
export function summarizePdfLines(
  statement: { openingBalanceCents: bigint | null; closingBalanceCents: bigint | null },
  lines: ReadonlyArray<{ amountCents: bigint | null }>,
): { linesSumCents: bigint; expectedChangeCents: bigint | null; differenceCents: bigint | null } {
  const linesSumCents = lines.reduce((sum, line) => sum + (line.amountCents ?? 0n), 0n);
  if (statement.openingBalanceCents === null || statement.closingBalanceCents === null) return { linesSumCents, expectedChangeCents: null, differenceCents: null };
  const expectedChangeCents = statement.closingBalanceCents - statement.openingBalanceCents;
  return { linesSumCents, expectedChangeCents, differenceCents: expectedChangeCents - linesSumCents };
}

/** Lê o PDF e devolve o extrato extraído (rascunho). Lança `StatementError` com a mensagem para a pessoa. */
export async function extractPdfStatement(content: Buffer, options: PdfExtractOptions = {}): Promise<PdfExtractedStatement> {
  if (!Buffer.isBuffer(content) || content.length === 0) throw new StatementError('STATEMENT_FILE_REQUIRED');
  if (content.length > PDF_STATEMENT_LIMITS.maxFileBytes) throw new StatementError('STATEMENT_FILE_TOO_LARGE');
  if (!isPdfContent(content)) throw new StatementError('STATEMENT_PDF_INVALID');
  const { pageCount, rows } = await readPdfRows(content, options);
  return parsePdfStatementRows(rows, pageCount);
}

// ------------------------------------------------------------------------------------------------------------
// Leitura do PDF (texto e posição).
// ------------------------------------------------------------------------------------------------------------

type TextItem = { str?: unknown; transform?: unknown; width?: unknown };

/** Opções internas (testes): prazo, memória e outro script de worker. */
export interface PdfExtractOptions {
  maxMillis?: number;
  maxHeapMb?: number;
  workerUrl?: URL;
  /** F3-FIX11: semáforo das leituras (padrão: o do processo). */
  pool?: PdfWorkerPool;
}

/** O worker roda do .js compilado (dist) e, nos testes, do próprio .ts (Node remove os tipos). */
function defaultWorkerUrl(): URL {
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  return new URL(`./pdf-statement.worker.${extension}`, import.meta.url);
}

/**
 * F3-FIX10: a leitura acontece num worker_thread (pdf-statement.worker.ts). O prazo é DURO: no fim dele o worker é
 * terminado (mata até um laço sem fim dentro do pdf.js) e a resposta é STATEMENT_PDF_TIMEOUT. A memória do worker tem
 * teto (`resourceLimits`): estourou → STATEMENT_PDF_TOO_HEAVY. O event loop da API nunca roda o pdf.js.
 */
// F7-C4: exportada para a leitura de documento da Sofia usar o mesmo processo separado.
export async function readPdfRows(content: Buffer, options: PdfExtractOptions): Promise<{ pageCount: number; rows: PdfTextRow[] }> {
  const release = await (options.pool ?? DEFAULT_PDF_WORKER_POOL).acquire();
  try {
    return await readPdfRowsInWorker(content, options);
  } finally {
    release();
  }
}

async function readPdfRowsInWorker(content: Buffer, options: PdfExtractOptions): Promise<{ pageCount: number; rows: PdfTextRow[] }> {
  const maxMillis = options.maxMillis ?? PDF_STATEMENT_LIMITS.maxMillis;
  const maxHeapMb = options.maxHeapMb ?? PDF_STATEMENT_LIMITS.maxWorkerHeapMb;
  // Cópia: o pdf.js toma posse do buffer que recebe (o hash do arquivo original continua valendo).
  const input: PdfWorkerInput = { dz23PdfWorker: true, content: new Uint8Array(content), maxPages: PDF_STATEMENT_LIMITS.maxPages, maxTextItems: PDF_STATEMENT_LIMITS.maxTextItems };
  const output = await new Promise<PdfWorkerOutput>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(options.workerUrl ?? defaultWorkerUrl(), {
      workerData: input,
      resourceLimits: { maxOldGenerationSizeMb: maxHeapMb, maxYoungGenerationSizeMb: Math.max(4, Math.floor(maxHeapMb / 8)), stackSizeMb: 4 },
      stdout: true,
      stderr: true,
    });
    // Mudo: nada que o worker escreva (pdf.js, Node) chega ao log da API.
    worker.stdout.resume();
    worker.stderr.resume();
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => undefined);
      action();
    };
    const timer = setTimeout(() => finish(() => reject(new StatementError('STATEMENT_PDF_TIMEOUT'))), maxMillis);
    worker.once('message', (message: PdfWorkerOutput) => finish(() => resolve(message)));
    worker.once('error', (error: unknown) => {
      const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
      finish(() => reject(new StatementError(code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'STATEMENT_PDF_TOO_HEAVY' : 'STATEMENT_PDF_INVALID')));
    });
    worker.once('exit', () => finish(() => reject(new StatementError('STATEMENT_PDF_INVALID'))));
  });
  if (!output.ok) throw new StatementError(output.code);
  const rows = output.pages.flatMap((pieces, index) => groupRows(index + 1, pieces.map(([str, x, y, width]) => ({ str, transform: [0, 0, 0, 0, x, y], width }))));
  if (rows.length === 0) throw new StatementError('STATEMENT_PDF_NO_TEXT');
  return { pageCount: output.pageCount, rows };
}
/** Pedaços de texto de uma página → linhas (de cima para baixo) com células (da esquerda para a direita). */
function groupRows(page: number, items: readonly TextItem[]): PdfTextRow[] {
  const pieces = items.flatMap((item) => {
    const transform = Array.isArray(item.transform) ? item.transform as unknown[] : [];
    const x = Number(transform[4]);
    const y = Number(transform[5]);
    const text = typeof item.str === 'string' ? item.str.replace(/\s+/gu, ' ') : '';
    const width = Number(item.width);
    if (!Number.isFinite(x) || !Number.isFinite(y) || text.trim() === '') return [];
    return [{ x, y, right: x + (Number.isFinite(width) && width > 0 ? width : 0), text }];
  }).sort((left, right) => (Math.abs(left.y - right.y) > 0.01 ? right.y - left.y : left.x - right.x));
  const rows: PdfTextRow[] = [];
  for (const piece of pieces) {
    const current = rows.at(-1);
    if (current && Math.abs(current.y - piece.y) <= 2) {
      current.cells.push({ x: piece.x, right: piece.right, text: piece.text });
    } else {
      rows.push({ page, y: piece.y, cells: [{ x: piece.x, right: piece.right, text: piece.text }] });
    }
  }
  for (const row of rows) row.cells = mergeCells(row.cells.sort((left, right) => left.x - right.x));
  return rows;
}

/** Pedaços colados (distância menor que 3 pt) são a mesma célula. */
function mergeCells(cells: readonly PdfTextCell[]): PdfTextCell[] {
  const merged: PdfTextCell[] = [];
  for (const cell of cells) {
    const last = merged.at(-1);
    if (last && cell.x - last.right < 3) {
      const gap = cell.x - last.right > 0.8 && !last.text.endsWith(' ') && !cell.text.startsWith(' ') ? ' ' : '';
      last.text = `${last.text}${gap}${cell.text}`;
      last.right = Math.max(last.right, cell.right);
    } else {
      merged.push({ ...cell });
    }
  }
  return merged.map((cell) => ({ ...cell, text: cell.text.trim() })).filter((cell) => cell.text !== '');
}

// ------------------------------------------------------------------------------------------------------------
// Tabela → extrato (função pura, testável sem PDF).
// ------------------------------------------------------------------------------------------------------------

type Money = { cents: bigint; sign: -1 | 1 | null; marker: 'C' | 'D' | null };
type MoneyCell = { kind: 'money'; money: Money; cell: PdfTextCell } | { kind: 'illegible'; cell: PdfTextCell } | { kind: 'text'; cell: PdfTextCell };

interface DraftLine {
  page: number;
  postedOn: string | null;
  amountCents: bigint | null;
  descriptionParts: string[];
  document: string | null;
  balanceAfterCents: bigint | null;
  reasons: Set<PdfLineReason>;
}

const MONTHS: Record<string, string> = { jan: '01', fev: '02', mar: '03', abr: '04', mai: '05', jun: '06', jul: '07', ago: '08', set: '09', out: '10', nov: '11', dez: '12' };
const MONTH_DATE = /^(\d{1,2})\s+(?:de\s+)?(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-zç]*\.?\s+(?:de\s+)?(\d{4})$/iu;
const NUMERIC_DATE = /^(\d{2})\/(\d{2})(?:\/(\d{4}|\d{2}))?$/u;
const STRICT_MONEY = /^([-+−])?\s*(?:R\$\s*)?([-+−])?\s*(\d{1,3}(?:\.\d{3})+|\d+),(\d{2})\s*([CD])?\s*([-+])?$/iu;
const LOOSE_MONEY = /^[-+−]?\s*(?:R\$\s*)?[-+−]?\s*[\d.,]*,[\d.,]*\s*[CD]?\s*[-+]?$|^[-+−]?\s*(?:R\$\s*)?[\d.,]+\s*[CD]$/iu;
const DOCUMENT = /^\d{1,20}$/u;

/** Sem acento, minúsculo, espaços únicos. */
function plain(value: string): string {
  return value.normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

export function parseBrazilianMoney(text: string): Money | null {
  const match = STRICT_MONEY.exec(text.trim());
  if (!match) return null;
  const [, before, afterSymbol, integer, decimals, marker, trailing] = match;
  const signs = [before, afterSymbol, trailing].filter((value): value is string => value !== undefined);
  if (signs.length > 1) return null;
  const cents = BigInt(integer!.replace(/\./gu, '')) * 100n + BigInt(decimals!);
  const upper = marker?.toUpperCase() as 'C' | 'D' | undefined;
  const sign: -1 | 1 | null = signs[0] !== undefined ? (signs[0] === '+' ? 1 : -1) : upper === 'D' ? -1 : upper === 'C' ? 1 : null;
  if (signs[0] !== undefined && upper !== undefined && (sign === 1) !== (upper === 'C')) return null;
  return { cents, sign, marker: upper ?? null };
}

function classify(cell: PdfTextCell): MoneyCell {
  const money = parseBrazilianMoney(cell.text);
  if (money) return { kind: 'money', money, cell };
  if (LOOSE_MONEY.test(cell.text.trim()) && /\d/u.test(cell.text)) return { kind: 'illegible', cell };
  return { kind: 'text', cell };
}

function signed(money: Money): bigint {
  return money.sign === -1 ? -money.cents : money.cents;
}

/** "dd/mm/aaaa" (ou "dd/mm" com o ano do período que o PDF declara). Data fora do período volta assim mesmo (a linha é marcada). */
function parseNumericDate(text: string, period: { from: string | null; to: string | null }): string | null {
  const match = NUMERIC_DATE.exec(text.trim());
  if (!match) return null;
  const [, day, month, rawYear] = match;
  if (rawYear) {
    const iso = `${rawYear.length === 2 ? `20${rawYear}` : rawYear}-${month}-${day}`;
    return isValidIsoDate(iso) ? iso : null;
  }
  const candidates = [...new Set([period.from, period.to].filter((bound): bound is string => bound !== null).map((bound) => `${bound.slice(0, 4)}-${month}-${day}`))]
    .filter(isValidIsoDate);
  return candidates.find((iso) => period.from !== null && period.to !== null && iso >= period.from && iso <= period.to) ?? candidates[0] ?? null;
}

function parseMonthDate(text: string): string | null {
  const match = MONTH_DATE.exec(text.trim());
  if (!match) return null;
  const [, day, month, year] = match;
  const iso = `${year}-${MONTHS[month!.toLowerCase()]}-${day!.padStart(2, '0')}`;
  return isValidIsoDate(iso) ? iso : null;
}

function rowText(row: PdfTextRow): string {
  return row.cells.map((cell) => cell.text).join(' ');
}

/** "Período: 01/11/2026 a 30/11/2026", "Extrato de … até …", "Movimentações de 01 NOV 2026 a 30 NOV 2026". */
function findPeriod(rows: readonly PdfTextRow[]): { from: string | null; to: string | null } {
  const numeric = /(\d{2}\/\d{2}\/\d{4})\s*(?:a|até|ate|à|-)\s*(\d{2}\/\d{2}\/\d{4})/iu;
  const named = /(\d{1,2}\s+(?:de\s+)?[a-zç]{3,9}\.?\s+(?:de\s+)?\d{4})\s*(?:a|até|ate|à|-)\s*(\d{1,2}\s+(?:de\s+)?[a-zç]{3,9}\.?\s+(?:de\s+)?\d{4})/iu;
  for (const row of rows) {
    const text = rowText(row);
    const byNumber = numeric.exec(text);
    if (byNumber) {
      const from = parseNumericDate(byNumber[1]!, { from: null, to: null });
      const to = parseNumericDate(byNumber[2]!, { from: null, to: null });
      if (from && to && from <= to) return { from, to };
    }
    const byName = named.exec(text);
    if (byName) {
      const from = parseMonthDate(byName[1]!);
      const to = parseMonthDate(byName[2]!);
      if (from && to && from <= to) return { from, to };
    }
  }
  return { from: null, to: null };
}

type BalanceKind = 'opening' | 'closing' | 'informative' | null;

/** "Saldo anterior/inicial" → abertura; "Saldo", "Saldo final/em/atual/total" → fechamento; "Saldo do dia", totais → informativo. */
function balanceKind(description: string): BalanceKind {
  const text = plain(description).replace(/^s a l d o\b/u, 'saldo');
  if (/^saldo (anterior|inicial)\b/u.test(text)) return 'opening';
  if (/^saldo (do dia|parcial|bloqueado|disponivel para)\b/u.test(text) || /^total de (entradas|saidas)\b/u.test(text)) return 'informative';
  if (/^saldo( final| em\b.*| atual| total| disponivel)?$/u.test(text)) return 'closing';
  return null;
}

interface Header {
  rowIndex: number;
  columns: Array<{ name: string; x: number; right: number }>;
}

function findHeader(rows: readonly PdfTextRow[], required: ReadonlyArray<readonly string[]>): Header | null {
  for (let index = 0; index < rows.length; index += 1) {
    const names = rows[index]!.cells.map((cell) => plain(cell.text));
    if (required.every((options) => names.some((name) => options.some((option) => name.startsWith(option))))) {
      return { rowIndex: index, columns: rows[index]!.cells.map((cell) => ({ name: plain(cell.text), x: cell.x, right: cell.right })) };
    }
  }
  return null;
}

function isHeaderRepeat(row: PdfTextRow, header: Header): boolean {
  const names = row.cells.map((cell) => plain(cell.text));
  return names.length === header.columns.length && names.every((name, index) => name === header.columns[index]!.name);
}

/** Tabela → extrato. Lança STATEMENT_PDF_LAYOUT_UNKNOWN quando nenhum dos 3 leiautes bate. */
export function parsePdfStatementRows(rows: readonly PdfTextRow[], pageCount: number): PdfExtractedStatement {
  const period = findPeriod(rows);
  const creditDebit = findHeader(rows, [['data'], ['lancamento', 'historico', 'descricao'], ['credito'], ['debito']]);
  const valueCd = creditDebit ? null : findHeader(rows, [['data'], ['historico', 'lancamento', 'descricao'], ['valor']]);
  const byDay = !creditDebit && !valueCd
    && rows.some((row) => parseMonthDate(row.cells[0]?.text ?? '') !== null)
    && rows.some((row) => ['opening', 'closing'].includes(balanceKind(row.cells[0]?.text ?? '') ?? ''));
  let result: Omit<PdfExtractedStatement, 'pageCount' | 'periodFrom' | 'periodTo' | 'skippedZeroLines'>;
  if (creditDebit) result = parseTable('credito-debito', rows, creditDebit, period);
  else if (valueCd) result = parseTable('valor-cd', rows, valueCd, period);
  else if (byDay) result = parseByDay(rows);
  else throw new StatementError('STATEMENT_PDF_LAYOUT_UNKNOWN');
  return finish({ ...result, pageCount, periodFrom: period.from, periodTo: period.to, skippedZeroLines: 0 }, result.layout !== 'agrupado-por-dia');
}

function newLine(page: number, postedOn: string | null): DraftLine {
  return { page, postedOn, amountCents: null, descriptionParts: [], document: null, balanceAfterCents: null, reasons: new Set() };
}

/** Leiautes em tabela (`valor-cd` e `credito-debito`). */
function parseTable(layout: 'valor-cd' | 'credito-debito', rows: readonly PdfTextRow[], header: Header, period: { from: string | null; to: string | null }) {
  const sideColumns = layout === 'credito-debito'
    ? (['credito', 'debito', 'saldo'] as const).flatMap((side) => {
      const column = header.columns.find((candidate) => candidate.name.startsWith(side));
      return column ? [{ side, center: (column.x + column.right) / 2 }] : [];
    })
    : [];
  const lines: DraftLine[] = [];
  let opening: bigint | null = null;
  let closing: bigint | null = null;
  let lastDate: string | null = null;
  let previous: DraftLine | null = null;
  for (const row of rows.slice(header.rowIndex + 1)) {
    if (isHeaderRepeat(row, header)) continue;
    const cells = row.cells.map(classify);
    const firstDate = cells[0]?.kind === 'text' ? parseNumericDate(cells[0].cell.text, period) : null;
    const rest = firstDate ? cells.slice(1) : cells;
    const texts = rest.filter((cell) => cell.kind === 'text').map((cell) => cell.cell.text);
    const moneys = rest.filter((cell): cell is Extract<MoneyCell, { kind: 'money' }> => cell.kind === 'money');
    const illegible = rest.some((cell) => cell.kind === 'illegible');
    const description = texts.filter((text, index) => index === 0 || !DOCUMENT.test(text)).join(' ');
    const kind = balanceKind(description);
    if (kind !== null) {
      const money = moneys.at(-1);
      if (money && kind === 'opening' && opening === null) opening = signed(money.money);
      if (money && kind === 'closing') closing = signed(money.money);
      previous = null;
      continue;
    }
    if (!firstDate && moneys.length === 0 && !illegible) {
      // Continuação do histórico (linha logo abaixo, mesma página) ou texto solto (rodapé, aviso): ignorado.
      if (previous && previous.page === row.page && texts.length > 0) previous.descriptionParts.push(...texts);
      continue;
    }
    const line = newLine(row.page, firstDate ?? lastDate);
    if (!firstDate) {
      const looksLikeDate = cells[0]?.kind === 'text' && /^\d{1,2}\/\d{1,2}/u.test(cells[0].cell.text);
      if (looksLikeDate || lastDate === null) line.reasons.add('data_ilegivel');
      if (looksLikeDate) line.postedOn = null;
    }
    lastDate = line.postedOn ?? lastDate;
    const docText = texts.find((text, index) => index > 0 && DOCUMENT.test(text));
    line.document = docText ?? null;
    line.descriptionParts.push(...texts.filter((text) => text !== docText));
    // F3-FIX10: células de dinheiro LEGÍVEIS e ILEGÍVEIS, da esquerda para a direita. Célula de valor ilegível deixa o
    // valor null (valor_ilegivel); o saldo legível nunca toma o lugar do valor.
    const amountCells = rest.filter((cell): cell is Exclude<MoneyCell, { kind: 'text' }> => cell.kind !== 'text');
    if (layout === 'valor-cd') {
      const [value, balance] = amountCells;
      if (value?.kind === 'money') {
        line.amountCents = signed(value.money);
        if (value.money.sign === null) line.reasons.add('sinal_incerto');
      } else {
        line.reasons.add('valor_ilegivel');
      }
      if (balance?.kind === 'money') line.balanceAfterCents = signed(balance.money);
    } else {
      const hasBalanceColumn = sideColumns.some((column) => column.side === 'saldo');
      let valueIllegible = false;
      for (const amountCell of amountCells) {
        const center = (amountCell.cell.x + amountCell.cell.right) / 2;
        const ranked = [...sideColumns].sort((left, right) => Math.abs(left.center - center) - Math.abs(right.center - center));
        const best = ranked[0];
        const ambiguous = ranked[1] !== undefined && best !== undefined && Math.abs(Math.abs(ranked[1].center - center) - Math.abs(best.center - center)) < 2;
        if (amountCell.kind === 'illegible') {
          // Ilegível na coluna do saldo só perde o saldo; em qualquer outro lugar (ou sem coluna de saldo) é o valor.
          if (!hasBalanceColumn || best?.side !== 'saldo' || ambiguous) valueIllegible = true;
          continue;
        }
        const money = amountCell;
        if (best?.side === 'saldo' && !ambiguous) {
          line.balanceAfterCents = signed(money.money);
          continue;
        }
        if (line.amountCents !== null) {
          line.reasons.add('sinal_incerto');
          continue;
        }
        if (!best || ambiguous) {
          line.amountCents = signed(money.money);
          if (money.money.sign === null) line.reasons.add('sinal_incerto');
          continue;
        }
        const columnSign = best.side === 'credito' ? 1n : -1n;
        if ((money.money.sign === 1 && columnSign < 0n) || (money.money.sign === -1 && columnSign > 0n)) line.reasons.add('sinal_incerto');
        line.amountCents = columnSign * money.money.cents;
      }
      if (valueIllegible) line.amountCents = null;
      if (line.amountCents === null) line.reasons.add('valor_ilegivel');
    }
    if (illegible && line.amountCents === null) line.reasons.add('valor_ilegivel');
    lines.push(line);
    previous = line;
  }
  return { layout, openingBalanceCents: opening, closingBalanceCents: closing, lines: lines.map(toExtracted) };
}

/** Leiaute `agrupado-por-dia`. */
function parseByDay(rows: readonly PdfTextRow[]) {
  const lines: DraftLine[] = [];
  let opening: bigint | null = null;
  let closing: bigint | null = null;
  let currentDate: string | null = null;
  let previous: DraftLine | null = null;
  for (const row of rows) {
    const cells = row.cells.map(classify);
    const dayTitle = parseMonthDate(row.cells[0]?.text ?? '');
    const texts = cells.filter((cell) => cell.kind === 'text').map((cell) => cell.cell.text);
    const moneys = cells.filter((cell): cell is Extract<MoneyCell, { kind: 'money' }> => cell.kind === 'money');
    const illegible = cells.some((cell) => cell.kind === 'illegible');
    if (dayTitle) {
      currentDate = dayTitle;
      previous = null;
      continue;
    }
    const description = texts.join(' ');
    const kind = balanceKind(description);
    if (kind !== null) {
      const money = moneys.at(-1);
      if (money && kind === 'opening' && opening === null) opening = signed(money.money);
      if (money && kind === 'closing') closing = signed(money.money);
      previous = null;
      continue;
    }
    if (moneys.length === 0 && !illegible) {
      if (previous && previous.page === row.page && currentDate === previous.postedOn && texts.length > 0) previous.descriptionParts.push(...texts);
      continue;
    }
    const line = newLine(row.page, currentDate);
    if (currentDate === null) line.reasons.add('data_ilegivel');
    line.descriptionParts.push(...texts);
    // F3-FIX10: o primeiro número da linha é o valor; ilegível → valor null, o saldo legível não toma o lugar dele.
    const [value, ...others] = cells.filter((cell): cell is Exclude<MoneyCell, { kind: 'text' }> => cell.kind !== 'text');
    if (value?.kind === 'money') {
      line.amountCents = signed(value.money);
      if (value.money.sign === null) line.reasons.add('sinal_incerto');
      const balance = others.at(-1);
      if (balance?.kind === 'money') line.balanceAfterCents = signed(balance.money);
    } else {
      line.reasons.add('valor_ilegivel');
    }
    lines.push(line);
    previous = line;
  }
  return { layout: 'agrupado-por-dia' as const, openingBalanceCents: opening, closingBalanceCents: closing, lines: lines.map(toExtracted) };
}

function toExtracted(line: DraftLine, index: number): PdfExtractedLine {
  const description = line.descriptionParts.join(' ').replace(/\s+/gu, ' ').trim().slice(0, PDF_DESCRIPTION_MAX);
  const reasons = new Set(line.reasons);
  if (description === '') reasons.add('sem_descricao');
  return {
    lineNo: index + 1,
    postedOn: line.postedOn,
    amountCents: line.amountCents,
    description: description === '' ? NO_DESCRIPTION : description,
    document: line.document ? line.document.slice(0, PDF_DOCUMENT_MAX) : null,
    balanceAfterCents: line.balanceAfterCents,
    reasons: PDF_LINE_REASONS.filter((reason) => reasons.has(reason)),
  };
}

/** Período, saldo corrido, valor zero, numeração e teto de linhas. */
function finish(statement: PdfExtractedStatement, checkRunningBalance: boolean): PdfExtractedStatement {
  let skippedZeroLines = 0;
  const kept = statement.lines.filter((line) => {
    if (line.amountCents === 0n) {
      skippedZeroLines += 1;
      return false;
    }
    return true;
  });
  if (kept.length > PDF_STATEMENT_LIMITS.maxLines) throw new StatementError('STATEMENT_TOO_MANY_LINES');
  let running: bigint | null = statement.openingBalanceCents;
  const lines = kept.map((line, index) => {
    const reasons = new Set(line.reasons);
    if (line.postedOn && statement.periodFrom && statement.periodTo && (line.postedOn < statement.periodFrom || line.postedOn > statement.periodTo)) {
      reasons.add('data_fora_do_periodo');
    }
    if (checkRunningBalance) {
      running = running !== null && line.amountCents !== null ? running + line.amountCents : null;
      if (line.balanceAfterCents !== null) {
        if (running !== null && running !== line.balanceAfterCents) reasons.add('saldo_da_linha_nao_bate');
        running = line.balanceAfterCents;
      }
    }
    return { ...line, lineNo: index + 1, reasons: PDF_LINE_REASONS.filter((reason) => reasons.has(reason)) };
  });
  if (lines.length === 0 && statement.openingBalanceCents === null && statement.closingBalanceCents === null) throw new StatementError('STATEMENT_PDF_LAYOUT_UNKNOWN');
  return { ...statement, lines, skippedZeroLines };
}
