import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { OfxParseError, parseOfx } from '../shared/src/ofx.js';

/*
 * F3-D1: leitor de OFX próprio (sem biblioteca). Extratos SINTÉTICOS em tests/fixtures/ofx
 * (gerados por evidencias/F03/D1/gerar_fixtures.py; nenhum dado de banco real):
 *   - 1.x SGML em CP1252 (acentos, "&amp;", valor com vírgula e com ponto, fuso "[-3:BRT]" e "[0:GMT]");
 *   - 2.x XML em UTF-8 (PAYEE/NAME, saldo LEDGERBAL);
 *   - "parecido com banco": CHARSET 1252 declarado com conteúdo em UTF-8, BANKID 0341, FITID repetido;
 *   - duas linhas idênticas no mesmo dia, sem FITID.
 */
const fixture = (name: string) => readFileSync(new URL(`./fixtures/ofx/${name}`, import.meta.url));

function errorOf(work: () => unknown): OfxParseError {
  try {
    work();
  } catch (error) {
    if (error instanceof OfxParseError) return error;
    throw error;
  }
  throw new Error('esperava OfxParseError');
}

describe('F3-D1: parseOfx', () => {
  it('1.x SGML em CP1252: "Pagto TARIFA" acentuado, valores "-1.234,56" e "-1234.56", conta, período e saldo', () => {
    const statement = parseOfx(fixture('sgml-1x-cp1252.ofx'));
    expect(statement).toMatchObject({
      bankCode: '001',
      branch: '1234-5',
      accountNumber: '98765-4',
      from: '2026-12-01',
      to: '2026-12-04',
      ledgerBalanceCents: 1_026_544,
      ledgerBalanceOn: '2026-12-04',
    });
    expect(statement.lines).toEqual([
      {
        postedOn: '2026-12-01',
        amountCents: -123_456,
        description: 'Pagto TARIFA PACOTE SERVIÇOS – AÇÃO JOSÉ',
        fitid: 'D1-0001',
        counterpartyName: null,
        counterpartyDocument: null,
        checkNumber: '000123',
      },
      {
        postedOn: '2026-12-02',
        amountCents: 250_000,
        description: 'PIX RECEBIDO - Cliente Fictício Ltda',
        fitid: 'D1-0002',
        counterpartyName: null,
        counterpartyDocument: null,
        checkNumber: null,
      },
      {
        // 02:00 em Greenwich é 23:00 do dia anterior em Brasília.
        postedOn: '2026-12-02',
        amountCents: -123_456,
        description: 'Boleto fornecedor & cia',
        fitid: 'D1-0003',
        counterpartyName: null,
        counterpartyDocument: null,
        checkNumber: null,
      },
    ]);
  });

  it('o mesmo 1.x com quebras CRLF lê igual', () => {
    const lf = fixture('sgml-1x-cp1252.ofx');
    const crlf = Buffer.from(lf.toString('latin1').replace(/\n/gu, '\r\n'), 'latin1');
    expect(parseOfx(crlf)).toEqual(parseOfx(lf));
  });

  it('2.x XML em UTF-8: PAYEE/NAME vira contraparte, BANKID "0237" vira "237", fuso com milissegundos', () => {
    const statement = parseOfx(fixture('xml-2x.ofx'));
    expect(statement).toMatchObject({
      bankCode: '237',
      branch: '0001',
      accountNumber: '55555-0',
      from: '2026-11-01',
      to: '2026-11-30',
      ledgerBalanceCents: 341_010,
      ledgerBalanceOn: '2026-11-30',
    });
    expect(statement.lines).toEqual([
      {
        postedOn: '2026-11-10',
        amountCents: -8_990,
        description: 'Débito automático - Conta de luz – instalação 123',
        fitid: 'X2-0001',
        counterpartyName: null,
        counterpartyDocument: null,
        checkNumber: null,
      },
      {
        postedOn: '2026-11-15',
        amountCents: 150_000,
        description: 'TED recebida',
        fitid: 'X2-0002',
        counterpartyName: 'Maria Exemplo',
        counterpartyDocument: null,
        checkNumber: null,
      },
    ]);
  });

  it('CHARSET 1252 declarado com conteúdo em UTF-8 lê os acentos certos; "+300.00" é crédito; espaços repetidos viram um', () => {
    const statement = parseOfx(fixture('itau-like.ofx'));
    expect(statement.bankCode).toBe('341');
    expect(statement.accountNumber).toBe('1234567890');
    expect(statement.lines.map((line) => [line.postedOn, line.amountCents, line.description, line.fitid])).toEqual([
      ['2026-12-05', -5_000, 'SISPAG FORNECEDOR ÁGUA', '20261205001'],
      ['2026-12-05', -7_500, 'SISPAG FORNECEDOR LUZ', '20261205001'],
      ['2026-12-06', 30_000, 'PIX TRANSF RECEBIDA', '20261206001'],
    ]);
  });

  it('duas linhas idênticas no mesmo dia sem FITID continuam duas linhas', () => {
    const statement = parseOfx(fixture('duplicadas-mesmo-dia.ofx'));
    expect(statement.lines).toHaveLength(2);
    expect(statement.lines[0]).toEqual(statement.lines[1]);
    expect(statement.lines[0]).toMatchObject({ postedOn: '2026-12-01', amountCents: -1_000, fitid: null, description: 'Tarifa avulsa' });
  });

  it('extrato sem lançamentos, com período, é válido (lista vazia)', () => {
    const empty = Buffer.from('OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nCHARSET:1252\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKACCTFROM><BANKID>001<ACCTID>1</BANKACCTFROM>'
      + '<BANKTRANLIST><DTSTART>20261201<DTEND>20261231</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>');
    expect(parseOfx(empty)).toMatchObject({ from: '2026-12-01', to: '2026-12-31', lines: [], ledgerBalanceCents: null, ledgerBalanceOn: null });
  });

  it('cartão de crédito (CCSTMTRS/CCACCTFROM) também lê', () => {
    const card = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><?OFX OFXHEADER="200" VERSION="220"?><OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS>'
      + '<CCACCTFROM><ACCTID>4111-XXXX</ACCTID></CCACCTFROM><BANKTRANLIST><DTSTART>20261201</DTSTART><DTEND>20261231</DTEND>'
      + '<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20261210</DTPOSTED><TRNAMT>-19.9</TRNAMT><FITID>C1</FITID><NAME>Assinatura</NAME></STMTTRN>'
      + '</BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>');
    const statement = parseOfx(card);
    expect(statement).toMatchObject({ bankCode: null, accountNumber: '4111-XXXX' });
    expect(statement.lines).toEqual([expect.objectContaining({ postedOn: '2026-12-10', amountCents: -1_990, description: 'Assinatura', fitid: 'C1' })]);
  });

  it('arquivo que não é OFX → OFX_INVALID na linha 1', () => {
    const error = errorOf(() => parseOfx(Buffer.from('Data;Descrição;Valor\n01/12/2026;Tarifa;-10,00\n')));
    expect(error.code).toBe('OFX_INVALID');
    expect(error.line).toBe(1);
  });

  it('valor ilegível → OFX_INVALID com a linha do TRNAMT', () => {
    const text = fixture('sgml-1x-cp1252.ofx').toString('latin1').replace('<TRNAMT>2500.00', '<TRNAMT>dois mil');
    const error = errorOf(() => parseOfx(Buffer.from(text, 'latin1')));
    expect(error.code).toBe('OFX_INVALID');
    const expectedLine = text.split('\n').findIndex((line) => line.startsWith('<TRNAMT>dois mil')) + 1;
    expect(error.line).toBe(expectedLine);
    expect(error.message).toMatch(/valor/iu);
  });

  it('data impossível ou lançamento sem data → OFX_INVALID com a linha', () => {
    const badDate = fixture('sgml-1x-cp1252.ofx').toString('latin1').replace('<DTPOSTED>20261202', '<DTPOSTED>20261332');
    const dateError = errorOf(() => parseOfx(Buffer.from(badDate, 'latin1')));
    expect(dateError.code).toBe('OFX_INVALID');
    expect(dateError.line).toBe(badDate.split('\n').findIndex((line) => line.startsWith('<DTPOSTED>20261332')) + 1);

    const noDate = fixture('sgml-1x-cp1252.ofx').toString('latin1').replace('<DTPOSTED>20261202\n', '');
    const missing = errorOf(() => parseOfx(Buffer.from(noDate, 'latin1')));
    expect(missing.code).toBe('OFX_INVALID');
    expect(missing.line).toBeGreaterThan(1);
  });

  it('valor com centavo fracionado ("10.005") → OFX_INVALID (nunca arredonda em silêncio)', () => {
    const text = fixture('xml-2x.ofx').toString('utf8').replace('<TRNAMT>-89.90</TRNAMT>', '<TRNAMT>-10.005</TRNAMT>');
    expect(errorOf(() => parseOfx(Buffer.from(text))).code).toBe('OFX_INVALID');
  });

  it('mais de uma conta no mesmo arquivo → OFX_INVALID (envie um arquivo por conta)', () => {
    const one = '<STMTTRNRS><STMTRS><BANKACCTFROM><BANKID>001<ACCTID>1</BANKACCTFROM><BANKTRANLIST><DTSTART>20261201<DTEND>20261231</BANKTRANLIST></STMTRS></STMTTRNRS>';
    const two = Buffer.from(`OFXHEADER:100\nDATA:OFXSGML\n\n<OFX><BANKMSGSRSV1>${one}${one}</BANKMSGSRSV1></OFX>`);
    const error = errorOf(() => parseOfx(two));
    expect(error.code).toBe('OFX_INVALID');
    expect(error.message).toMatch(/uma conta/iu);
  });
});
