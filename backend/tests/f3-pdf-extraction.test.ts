import { afterEach, describe, expect, it, vi } from 'vitest';

import { PDF_STATEMENT_LIMITS, StatementError, extractPdfStatement, summarizePdfLines } from '../api/src/banking/statements/index.js';
import {
  LAYOUT_A_EXPECTED,
  LAYOUT_B_EXPECTED,
  LAYOUT_C_EXPECTED,
  brokenPdf,
  layoutADoubtfulPdf,
  layoutAPdf,
  layoutBPdf,
  layoutCPdf,
  passwordPdf,
  scannedPdf,
  tooManyPagesPdf,
  unknownLayoutPdf,
} from './f3-pdf-fixtures.js';

/*
 * F3-PDF (REQ-F3-012, Plano §18.17): leitura DETERMINÍSTICA do extrato em PDF de texto (sem OCR, sem serviço externo).
 *   - 3 leiautes comuns (sintéticos, sem marca): valor com C/D, colunas crédito/débito, agrupado por dia;
 *   - dinheiro em centavos BigInt; soma das linhas × (saldo final − saldo inicial) → differenceCents;
 *   - linha duvidosa marcada com o motivo (sinal incerto, data fora do período, saldo da linha que não fecha, valor ilegível);
 *   - recusa clara: sem texto (escaneado), com senha, páginas demais, grande demais, leiaute desconhecido, arquivo quebrado;
 *   - nada do PDF é executado (JavaScript embutido é ignorado) e nada é escrito no console (sem dado pessoal em log).
 */
type Expected = typeof LAYOUT_A_EXPECTED | typeof LAYOUT_B_EXPECTED | typeof LAYOUT_C_EXPECTED;

async function errorOf(promise: Promise<unknown>): Promise<StatementError> {
  try {
    await promise;
  } catch (error) {
    return error as StatementError;
  }
  throw new Error('esperava erro');
}

function expectLayout(statement: Awaited<ReturnType<typeof extractPdfStatement>>, expected: Expected): void {
  expect(statement.layout).toBe(expected.layout);
  expect(statement.periodFrom).toBe(expected.periodFrom);
  expect(statement.periodTo).toBe(expected.periodTo);
  expect(statement.openingBalanceCents).toBe(expected.openingBalanceCents);
  expect(statement.closingBalanceCents).toBe(expected.closingBalanceCents);
  expect(statement.lines.map((line) => ({ postedOn: line.postedOn, amountCents: line.amountCents, description: line.description, document: line.document })))
    .toEqual(expected.lines.map((line) => ({ ...line })));
  expect(statement.lines.map((line) => line.lineNo)).toEqual(expected.lines.map((_line, index) => index + 1));
  for (const line of statement.lines) expect(line.reasons, `linha ${line.lineNo}`).toEqual([]);
  const summary = summarizePdfLines(statement, statement.lines);
  expect(summary.differenceCents).toBe(0n);
  expect(summary.expectedChangeCents).toBe(expected.closingBalanceCents - expected.openingBalanceCents);
  expect(typeof summary.linesSumCents).toBe('bigint');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('F3-PDF: extração dos 3 leiautes', () => {
  it('leiaute A (valor com C/D): saldo anterior e final, histórico em duas linhas, documento, sinais pelo C/D', async () => {
    const statement = await extractPdfStatement(layoutAPdf());
    expectLayout(statement, LAYOUT_A_EXPECTED);
    expect(statement.pageCount).toBe(1);
    expect(statement.lines[0]!.balanceAfterCents).toBe(1_150_000n);
  });

  it('leiaute B (colunas crédito e débito): o lado vem da coluna; duas linhas iguais ficam duas', async () => {
    const statement = await extractPdfStatement(layoutBPdf());
    expectLayout(statement, LAYOUT_B_EXPECTED);
  });

  it('leiaute C (agrupado por dia, em 2 páginas): a data vem do título do dia; sinal pelo +/−', async () => {
    const statement = await extractPdfStatement(layoutCPdf());
    expectLayout(statement, LAYOUT_C_EXPECTED);
    expect(statement.pageCount).toBe(2);
  });

  it('é determinístico: o mesmo PDF dá exatamente a mesma extração', async () => {
    const pdf = layoutBPdf();
    expect(await extractPdfStatement(pdf)).toEqual(await extractPdfStatement(Buffer.from(pdf)));
  });
});

describe('F3-PDF: validação da soma e linhas duvidosas', () => {
  it('soma que não bate com o saldo final: differenceCents = (final − inicial) − soma das linhas', async () => {
    const statement = await extractPdfStatement(layoutAPdf({ closing: '11.000,00 C' }));
    const summary = summarizePdfLines(statement, statement.lines);
    expect(summary.linesSumCents).toBe(113_365n);
    expect(summary.expectedChangeCents).toBe(100_000n);
    expect(summary.differenceCents).toBe(-13_365n);
  });

  it('sem saldos no PDF: differenceCents fica null (não dá para conferir a soma), nunca 0 inventado', () => {
    const summary = summarizePdfLines({ openingBalanceCents: null, closingBalanceCents: 10n }, [{ amountCents: 10n }]);
    expect(summary).toEqual({ linesSumCents: 10n, expectedChangeCents: null, differenceCents: null });
  });

  it('linhas duvidosas saem marcadas com o motivo; as boas não', async () => {
    const statement = await extractPdfStatement(layoutADoubtfulPdf());
    expect(statement.lines).toHaveLength(7);
    expect(statement.lines.slice(0, 3).map((line) => line.reasons)).toEqual([[], [], []]);
    expect(statement.lines.slice(3).map((line) => ({ lineNo: line.lineNo, reasons: line.reasons, amountCents: line.amountCents, postedOn: line.postedOn }))).toEqual([
      { lineNo: 4, reasons: ['sinal_incerto'], amountCents: 9_990n, postedOn: '2026-11-12' },
      { lineNo: 5, reasons: ['data_fora_do_periodo'], amountCents: 1_000n, postedOn: '2026-12-15' },
      { lineNo: 6, reasons: ['saldo_da_linha_nao_bate'], amountCents: 100n, postedOn: '2026-11-17' },
      { lineNo: 7, reasons: ['valor_ilegivel'], amountCents: null, postedOn: '2026-11-18' },
    ]);
    // A soma ignora o valor ilegível e não fecha: a tela mostra a diferença.
    expect(summarizePdfLines(statement, statement.lines).differenceCents).not.toBe(0n);
  });
});

describe('F3-PDF: recusas com mensagem clara (sem OCR nesta tarefa)', () => {
  it.each([
    ['escaneado / sem texto', 'STATEMENT_PDF_NO_TEXT', scannedPdf, 422, /não tem texto/u],
    ['protegido por senha', 'STATEMENT_PDF_ENCRYPTED', passwordPdf, 422, /senha/u],
    ['leiaute desconhecido', 'STATEMENT_PDF_LAYOUT_UNKNOWN', unknownLayoutPdf, 422, /leiaute/u],
    ['arquivo quebrado', 'STATEMENT_PDF_INVALID', brokenPdf, 422, /não deu para abrir/u],
  ] as const)('%s → %s', async (_label, code, build, status, message) => {
    const error = await errorOf(extractPdfStatement(build()));
    expect(error).toBeInstanceOf(StatementError);
    expect(error).toMatchObject({ code, statusCode: status });
    expect(error.message).toMatch(message);
  });

  it(`mais de ${PDF_STATEMENT_LIMITS.maxPages} páginas → STATEMENT_PDF_TOO_MANY_PAGES (413), sem ler as páginas`, async () => {
    expect(PDF_STATEMENT_LIMITS.maxPages).toBe(30);
    const error = await errorOf(extractPdfStatement(tooManyPagesPdf(PDF_STATEMENT_LIMITS.maxPages + 1)));
    expect(error).toMatchObject({ code: 'STATEMENT_PDF_TOO_MANY_PAGES', statusCode: 413 });
    expect(error.message).toMatch(/páginas/u);
  });

  it('acima de 5 MB → STATEMENT_FILE_TOO_LARGE antes de abrir o PDF', async () => {
    const big = Buffer.concat([layoutAPdf(), Buffer.alloc(PDF_STATEMENT_LIMITS.maxFileBytes, 0x20)]);
    expect(await errorOf(extractPdfStatement(big))).toMatchObject({ code: 'STATEMENT_FILE_TOO_LARGE', statusCode: 413 });
  });

  it('o que não começa com %PDF- não é aberto como PDF', async () => {
    expect(await errorOf(extractPdfStatement(Buffer.from('Data;Valor\n01/11/2026;10,00\n')))).toMatchObject({ code: 'STATEMENT_PDF_INVALID' });
  });
});

describe('F3-PDF: segurança da leitura', () => {
  it('JavaScript embutido no PDF não roda: a extração sai normal e nada muda fora', async () => {
    const statement = await extractPdfStatement(layoutAPdf({ javascript: true }));
    expect(statement.lines).toHaveLength(3);
    expect((globalThis as Record<string, unknown>).__dz23PdfPwned).toBeUndefined();
  });

  it('não escreve nada no console (o leitor fica mudo: sem dado do extrato em log)', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    await extractPdfStatement(layoutCPdf());
    await errorOf(extractPdfStatement(passwordPdf()));
    await errorOf(extractPdfStatement(brokenPdf()));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('o buffer recebido não é consumido (o hash do arquivo continua valendo depois da leitura)', async () => {
    const pdf = layoutAPdf();
    const copy = Buffer.from(pdf);
    await extractPdfStatement(pdf);
    expect(pdf.equals(copy)).toBe(true);
  });
});
