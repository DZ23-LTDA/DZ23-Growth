import { describe, expect, it } from 'vitest';

import { CsvStatementError, parseCsvStatement } from '../api/src/banking/statements/csv-statement.js';

import type { CsvStatementMapping } from '../api/src/banking/statements/csv-statement.js';

/*
 * F3-D1: extrato em CSV com mapeamento de colunas (o banco não manda OFX ou a pessoa prefere a
 * planilha). Arquivos SINTÉTICOS montados aqui. Colunas pelo nome do cabeçalho (sem diferença de
 * maiúscula e espaços nas pontas); separador `;`, `,` ou tabulação detectado no cabeçalho; aspas
 * do RFC 4180; UTF-8 (com ou sem BOM) ou Windows-1252.
 */
const debitCredit: CsvStatementMapping = {
  dateColumn: 'Data',
  dateFormat: 'DD/MM/AAAA',
  descriptionColumn: 'Histórico',
  debitColumn: 'Débito',
  creditColumn: 'Crédito',
  decimal: ',',
  documentColumn: 'Documento',
};

function errorOf(work: () => unknown): CsvStatementError {
  try {
    work();
  } catch (error) {
    if (error instanceof CsvStatementError) return error;
    throw error;
  }
  throw new Error('esperava CsvStatementError');
}

const cp1252 = (text: string) => Buffer.from(new Uint8Array([...text].map((char) => {
  const code = char.codePointAt(0)!;
  if (code > 0xff) throw new Error(`fora do latin1: ${char}`);
  return code;
})));

describe('F3-D1: parseCsvStatement', () => {
  it('débito e crédito em colunas separadas, ";" e vírgula decimal, Windows-1252; linha de saldo sem valor é pulada', () => {
    const csv = cp1252([
      'Data;Histórico;Débito;Crédito;Documento',
      '01/12/2026;Tarifa pacote serviços;12,50;;',
      '02/12/2026;PIX recebido Fulano;;1.500,00;12.345.678/0001-90',
      '02/12/2026;SALDO DO DIA;;;',
      '',
    ].join('\r\n'));
    const statement = parseCsvStatement(csv, debitCredit);
    expect(statement).toMatchObject({ bankCode: null, branch: null, accountNumber: null, from: '2026-12-01', to: '2026-12-02', ledgerBalanceCents: null });
    expect(statement.lines).toEqual([
      { postedOn: '2026-12-01', amountCents: -1_250, description: 'Tarifa pacote serviços', fitid: null, counterpartyName: null, counterpartyDocument: null, checkNumber: null },
      { postedOn: '2026-12-02', amountCents: 150_000, description: 'PIX recebido Fulano', fitid: null, counterpartyName: null, counterpartyDocument: '12345678000190', checkNumber: null },
    ]);
  });

  it('débito que já vem negativo continua saída; crédito negativo é recusado', () => {
    const csv = Buffer.from('Data;Histórico;Débito;Crédito\n01/12/2026;Tarifa;-12,50;\n', 'utf8');
    expect(parseCsvStatement(csv, { ...debitCredit, documentColumn: undefined }).lines[0]!.amountCents).toBe(-1_250);
    const bad = Buffer.from('Data;Histórico;Débito;Crédito\n01/12/2026;Estorno;;-5,00\n', 'utf8');
    const error = errorOf(() => parseCsvStatement(bad, { ...debitCredit, documentColumn: undefined }));
    expect(error).toMatchObject({ code: 'CSV_INVALID', line: 2 });
  });

  it('coluna única de valor com sinal, "," e ponto decimal, AAAA-MM-DD, aspas com vírgula e aspas dobradas, UTF-8 com BOM', () => {
    const csv = Buffer.from('\uFEFFdate, description ,amount\n2026-12-01,"Compra, loja ""X""",-10.50\n2026-12-03,Depósito,200\n', 'utf8');
    const statement = parseCsvStatement(csv, { dateColumn: 'DATE', dateFormat: 'AAAA-MM-DD', descriptionColumn: 'Description', amountColumn: 'amount', decimal: '.' });
    expect(statement.lines.map((line) => [line.postedOn, line.amountCents, line.description])).toEqual([
      ['2026-12-01', -1_050, 'Compra, loja "X"'],
      ['2026-12-03', 20_000, 'Depósito'],
    ]);
    expect(statement).toMatchObject({ from: '2026-12-01', to: '2026-12-03' });
  });

  it('tabulação como separador; valor com "R$", parênteses (negativo) e sufixo D/C', () => {
    const csv = Buffer.from('Data\tDescrição\tValor\n05/12/2026\tCompra\t(R$ 1.234,56)\n06/12/2026\tTarifa\t9,90 D\n07/12/2026\tCrédito\t100,00 C\n', 'utf8');
    const statement = parseCsvStatement(csv, { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Descrição', amountColumn: 'Valor', decimal: ',' });
    expect(statement.lines.map((line) => line.amountCents)).toEqual([-123_456, -990, 10_000]);
  });

  it('quebra de linha dentro de aspas fica na descrição (sem quebra) e a linha do erro conta a linha física', () => {
    const csv = Buffer.from('Data;Histórico;Valor\n01/12/2026;"Pagamento\nfornecedor";-1,00\n31/02/2026;Inválida;-2,00\n', 'utf8');
    const mapping: CsvStatementMapping = { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', amountColumn: 'Valor', decimal: ',' };
    const error = errorOf(() => parseCsvStatement(csv, mapping));
    expect(error).toMatchObject({ code: 'CSV_INVALID', line: 4 });
    expect(error.message).toMatch(/data/iu);
    const ok = parseCsvStatement(Buffer.from('Data;Histórico;Valor\n01/12/2026;"Pagamento\nfornecedor";-1,00\n', 'utf8'), mapping);
    expect(ok.lines[0]!.description).toBe('Pagamento fornecedor');
  });

  it('valor ilegível ou com centavo fracionado → CSV_INVALID com a linha', () => {
    const mapping: CsvStatementMapping = { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', amountColumn: 'Valor', decimal: ',' };
    expect(errorOf(() => parseCsvStatement(Buffer.from('Data;Histórico;Valor\n01/12/2026;X;dez reais\n'), mapping))).toMatchObject({ code: 'CSV_INVALID', line: 2 });
    expect(errorOf(() => parseCsvStatement(Buffer.from('Data;Histórico;Valor\n01/12/2026;X;1,234\n'), mapping))).toMatchObject({ code: 'CSV_INVALID', line: 2 });
  });

  it('mapeamento com coluna que não existe no cabeçalho ou sem coluna de valor → CSV_MAPPING_INVALID', () => {
    const csv = Buffer.from('Data;Histórico;Valor\n01/12/2026;X;-1,00\n');
    const missing = errorOf(() => parseCsvStatement(csv, { dateColumn: 'Dia', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', amountColumn: 'Valor', decimal: ',' }));
    expect(missing.code).toBe('CSV_MAPPING_INVALID');
    expect(missing.message).toContain('Dia');
    const noAmount = errorOf(() => parseCsvStatement(csv, { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', decimal: ',' }));
    expect(noAmount.code).toBe('CSV_MAPPING_INVALID');
    const both = errorOf(() => parseCsvStatement(csv, { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', amountColumn: 'Valor', debitColumn: 'Valor', decimal: ',' }));
    expect(both.code).toBe('CSV_MAPPING_INVALID');
  });

  it('só o cabeçalho → nenhuma linha e período vazio; arquivo vazio → CSV_INVALID', () => {
    const mapping: CsvStatementMapping = { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', amountColumn: 'Valor', decimal: ',' };
    expect(parseCsvStatement(Buffer.from('Data;Histórico;Valor\n'), mapping)).toMatchObject({ lines: [], from: null, to: null });
    expect(errorOf(() => parseCsvStatement(Buffer.alloc(0), mapping)).code).toBe('CSV_INVALID');
  });

  it('aspas sem fechar → CSV_INVALID', () => {
    const mapping: CsvStatementMapping = { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', amountColumn: 'Valor', decimal: ',' };
    expect(errorOf(() => parseCsvStatement(Buffer.from('Data;Histórico;Valor\n01/12/2026;"aberta;-1,00\n'), mapping)).code).toBe('CSV_INVALID');
  });
});
