import { describe, expect, it } from 'vitest';

import { PDF_STATEMENT_LIMITS, StatementError, createPdfWorkerPool, extractPdfStatement, parsePdfStatementRows, type PdfTextRow } from '../api/src/banking/statements/index.js';
import { LAYOUT_A_EXPECTED, layoutAPdf } from './f3-pdf-fixtures.js';

/*
 * F3-FIX10 item 1 (auditoria lote 13 — Codex MÉDIO, Qwen):
 *   - a leitura do PDF roda num worker_thread com prazo DURO (o worker é morto) e limite de memória: um PDF que trava o
 *     pdf.js não segura o event loop da API;
 *   - isEvalSupported:false explícito nas opções do pdf.js;
 *   - célula de valor ilegível marca a linha `valor_ilegivel` (valor null) mesmo quando a célula do saldo é legível —
 *     antes o saldo virava o valor no leiaute valor-cd e no crédito/débito sem coluna de saldo.
 */
async function errorOf(promise: Promise<unknown>): Promise<StatementError> {
  try {
    await promise;
  } catch (error) {
    return error as StatementError;
  }
  throw new Error('esperava erro');
}

function cells(y: number, list: ReadonlyArray<readonly [number, string]>): PdfTextRow {
  return { page: 1, y, cells: list.map(([x, text]) => ({ x, right: x + text.length * 4, text })) };
}

const HANG_WORKER = new URL('./fixtures/pdf-worker/hang.mjs', import.meta.url);
const HOG_WORKER = new URL('./fixtures/pdf-worker/hog.mjs', import.meta.url);

describe('F3-FIX10: leitura do PDF fora do event loop', () => {
  it('a leitura real continua igual (agora dentro do worker)', async () => {
    const statement = await extractPdfStatement(layoutAPdf());
    expect(statement.layout).toBe(LAYOUT_A_EXPECTED.layout);
    expect(statement.lines.map((line) => line.amountCents)).toEqual(LAYOUT_A_EXPECTED.lines.map((line) => line.amountCents));
  });

  it('leitor travado: prazo duro mata o worker (STATEMENT_PDF_TIMEOUT) e o event loop principal segue girando', async () => {
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 10);
    const started = Date.now();
    try {
      const error = await errorOf(extractPdfStatement(layoutAPdf(), { maxMillis: 400, workerUrl: HANG_WORKER }));
      expect(error).toBeInstanceOf(StatementError);
      expect(error).toMatchObject({ code: 'STATEMENT_PDF_TIMEOUT', statusCode: 422 });
    } finally {
      clearInterval(timer);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
    // Se a leitura rodasse no event loop principal, nenhum tique aconteceria durante o laço sem fim.
    expect(ticks).toBeGreaterThan(5);
  });

  // Junção O5 (pendência f): sozinho o worker estoura o limite de memória em ~60 ms (sob 64 processos de carga de CPU, até
  // ~2,2 s); com a suíte inteira e outra carga pesada na máquina (FIX-O4b, `14-…-com-carga`) o prazo de 15 s venceu ANTES do
  // limite de memória e a resposta foi STATEMENT_PDF_TIMEOUT. O prazo DESTE teste sobe para 60 s (4× o que falhou) e o do vitest
  // para 75 s; a asserção é a mesma (TOO_HEAVY, nunca TIMEOUT) e o teste continua levando ~70 ms numa máquina livre.
  it('leitor que come memória: o limite do worker vale e a resposta é clara (STATEMENT_PDF_TOO_HEAVY)', async () => {
    const error = await errorOf(extractPdfStatement(layoutAPdf(), { maxMillis: 60_000, maxHeapMb: 16, workerUrl: HOG_WORKER }));
    expect(error).toBeInstanceOf(StatementError);
    expect(error).toMatchObject({ code: 'STATEMENT_PDF_TOO_HEAVY', statusCode: 422 });
    expect(error.message).toMatch(/pesado/u);
  }, 75_000);

  it('limites do worker são explícitos', () => {
    expect(PDF_STATEMENT_LIMITS.maxMillis).toBe(20_000);
    expect(PDF_STATEMENT_LIMITS.maxWorkerHeapMb).toBeGreaterThanOrEqual(64);
    expect(PDF_STATEMENT_LIMITS.maxWorkerHeapMb).toBeLessThanOrEqual(512);
  });

  it('pdf.js sem eval (isEvalSupported:false explícito), sem XFA, sem fontes', async () => {
    const { PDF_DOCUMENT_OPTIONS } = await import('../api/src/banking/statements/pdf-statement.worker.js');
    expect(PDF_DOCUMENT_OPTIONS).toMatchObject({ isEvalSupported: false, enableXfa: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 });
  });
});

describe('F3-FIX10: célula de valor ilegível nunca vira o saldo', () => {
  it('valor-cd: valor ilegível e saldo legível → valor null, valor_ilegivel, saldo continua saldo', () => {
    const rows = [
      cells(780, [[40, 'Período: 01/11/2026 a 30/11/2026']]),
      cells(740, [[40, 'Data'], [100, 'Histórico'], [330, 'Documento'], [410, 'Valor R$'], [490, 'Saldo R$']]),
      cells(724, [[40, '31/10/2026'], [100, 'SALDO ANTERIOR'], [490, '10.000,00 C']]),
      cells(710, [[40, '03/11/2026'], [100, 'PIX RECEBIDO'], [410, '1.5.0,0 C'], [490, '11.500,00 C']]),
    ];
    const statement = parsePdfStatementRows(rows, 1);
    expect(statement.layout).toBe('valor-cd');
    expect(statement.lines).toHaveLength(1);
    expect(statement.lines[0]).toMatchObject({ amountCents: null, balanceAfterCents: 1_150_000n });
    expect(statement.lines[0]!.reasons).toContain('valor_ilegivel');
  });

  it('crédito/débito SEM coluna de saldo: valor ilegível e um número legível à direita → valor null, valor_ilegivel', () => {
    const rows = [
      cells(780, [[40, 'Período: 01/11/2026 a 30/11/2026']]),
      cells(740, [[40, 'Data'], [100, 'Lançamento'], [360, 'Crédito'], [430, 'Débito']]),
      cells(710, [[40, '02/11/2026'], [100, 'TED RECEBIDA'], [362, '8.0,0'], [500, '2.800,00']]),
    ];
    const statement = parsePdfStatementRows(rows, 1);
    expect(statement.layout).toBe('credito-debito');
    expect(statement.lines).toHaveLength(1);
    expect(statement.lines[0]!.amountCents).toBeNull();
    expect(statement.lines[0]!.reasons).toContain('valor_ilegivel');
  });

  it('crédito/débito COM coluna de saldo: saldo ilegível não derruba o valor legível', () => {
    const rows = [
      cells(780, [[40, 'Período: 01/11/2026 a 30/11/2026']]),
      cells(740, [[40, 'Data'], [100, 'Lançamento'], [360, 'Crédito'], [430, 'Débito'], [500, 'Saldo']]),
      cells(710, [[40, '02/11/2026'], [100, 'TED RECEBIDA'], [362, '800,00'], [500, '2.8.0,0']]),
    ];
    const statement = parsePdfStatementRows(rows, 1);
    expect(statement.lines[0]).toMatchObject({ amountCents: 80_000n, balanceAfterCents: null });
    expect(statement.lines[0]!.reasons).not.toContain('valor_ilegivel');
  });

  it('agrupado por dia: valor ilegível antes do saldo legível → valor null, valor_ilegivel', () => {
    const rows = [
      cells(780, [[40, 'Saldo inicial'], [460, 'R$ 500,00']]),
      cells(760, [[40, '03 NOV 2026']]),
      cells(740, [[40, 'Compra no débito'], [400, '- R$ 2,3,50'], [480, 'R$ 476,50']]),
      cells(700, [[40, 'Saldo final'], [460, 'R$ 476,50']]),
    ];
    const statement = parsePdfStatementRows(rows, 1);
    expect(statement.layout).toBe('agrupado-por-dia');
    expect(statement.lines[0]!.amountCents).toBeNull();
    expect(statement.lines[0]!.reasons).toContain('valor_ilegivel');
  });
});

/*
 * F3-FIX11 item 6b (auditoria lote 15): limite de workers do PDF por processo. Cada leitura abre um worker com até 256 MB;
 * muitos PDFs ao mesmo tempo derrubariam o processo. Agora há um semáforo por processo (fila curta): passou do limite e
 * da fila → recusa clara (503 STATEMENT_PDF_BUSY, "tente de novo"), sem abrir worker.
 */
describe('F3-FIX11: leitura do PDF com limite de workers simultâneos', () => {
  it('limites explícitos: até 2 leituras ao mesmo tempo e 4 na fila por processo', () => {
    expect(PDF_STATEMENT_LIMITS.maxConcurrentWorkers).toBe(2);
    expect(PDF_STATEMENT_LIMITS.maxQueuedReads).toBe(4);
  });

  it('cheio (1 lendo, fila 1 ocupada): a terceira é recusada na hora com STATEMENT_PDF_BUSY 503; a da fila roda quando a vaga abre', async () => {
    const pool = createPdfWorkerPool({ maxConcurrent: 1, maxQueued: 1 });
    expect(pool.stats()).toEqual({ running: 0, queued: 0 });
    const first = errorOf(extractPdfStatement(layoutAPdf(), { maxMillis: 600, workerUrl: HANG_WORKER, pool }));
    const second = extractPdfStatement(layoutAPdf(), { pool });
    expect(pool.stats()).toEqual({ running: 1, queued: 1 });
    const started = Date.now();
    const third = await errorOf(extractPdfStatement(layoutAPdf(), { pool }));
    expect(Date.now() - started).toBeLessThan(200);
    expect(third).toBeInstanceOf(StatementError);
    expect(third).toMatchObject({ code: 'STATEMENT_PDF_BUSY', statusCode: 503 });
    expect(third.message).toMatch(/tente de novo/iu);
    expect((await first).code).toBe('STATEMENT_PDF_TIMEOUT');
    expect((await second).layout).toBe(LAYOUT_A_EXPECTED.layout);
    expect(pool.stats()).toEqual({ running: 0, queued: 0 });
  });

  it('a vaga volta mesmo quando a leitura falha (PDF inválido não ocupa o semáforo)', async () => {
    const pool = createPdfWorkerPool({ maxConcurrent: 1, maxQueued: 0 });
    for (let round = 0; round < 3; round += 1) {
      expect((await errorOf(extractPdfStatement(layoutAPdf(), { maxMillis: 300, workerUrl: HANG_WORKER, pool }))).code).toBe('STATEMENT_PDF_TIMEOUT');
    }
    expect(pool.stats()).toEqual({ running: 0, queued: 0 });
  });
  it('lote 16 (Codex MÉDIO): a espera na fila tem prazo próprio; venceu → STATEMENT_PDF_BUSY e sai da fila', async () => {
    const pool = createPdfWorkerPool({ maxConcurrent: 1, maxQueued: 2, maxWaitMillis: 150 });
    const first = errorOf(extractPdfStatement(layoutAPdf(), { maxMillis: 800, workerUrl: HANG_WORKER, pool }));
    const started = Date.now();
    const waited = await errorOf(extractPdfStatement(layoutAPdf(), { pool }));
    expect(Date.now() - started).toBeLessThan(600);
    expect(waited).toMatchObject({ code: 'STATEMENT_PDF_BUSY', statusCode: 503 });
    expect(pool.stats()).toEqual({ running: 1, queued: 0 });
    expect((await first).code).toBe('STATEMENT_PDF_TIMEOUT');
    expect(pool.stats()).toEqual({ running: 0, queued: 0 });
  });

  it('o prazo padrão da fila cabe no prazo de uma leitura', () => {
    expect(PDF_STATEMENT_LIMITS.maxQueueWaitMillis).toBeGreaterThan(0);
    expect(PDF_STATEMENT_LIMITS.maxQueueWaitMillis).toBeLessThanOrEqual(PDF_STATEMENT_LIMITS.maxMillis);
  });
});
