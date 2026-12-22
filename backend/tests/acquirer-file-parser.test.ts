import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { ACQUIRER_FILE_HEADER, ACQUIRER_FILE_MAX_BYTES, CardReconError, moneyTextToCents, parseAcquirerFile } from '../api/src/card-reconciliation/index.js';

/*
 * F5-D5: leitor ESTRITO do arquivo do adquirente (layout SINTÉTICO "Extrato de cartões DZ23 v1"; PEND-83). O arquivo é dado
 * não confiável: valores em centavos por texto, bruto − taxas = líquido exato, cabeçalho e colunas fixos, sem fórmula de
 * planilha, tamanho limitado e NENHUM número de cartão (o mesmo detector da maquininha, com o corpus compartilhado com o banco).
 */
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/adquirente/${name}`, import.meta.url)));
const HEADER = ACQUIRER_FILE_HEADER.join(';');
const CNPJ = '12ABC345SINT20';
const LINE = `venda;${CNPJ};EC-SINTETICO-01;2026-12-10;000111;A11111;VISA;debito;1;1;100.00;1.39;0.00;98.61;2026-12-11;;1111`;
const bytes = (text: string) => new TextEncoder().encode(text);
const file = (...lines: string[]) => bytes(`${[HEADER, ...lines].join('\n')}\n`);
const PARTS = LINE.split(';');
const lineWith = (column: string, value: string) => PARTS.map((part, index) => (ACQUIRER_FILE_HEADER[index] === column ? value : part)).join(';');

function refused(input: { fileName?: string; bytes: Uint8Array }): CardReconError {
  try {
    parseAcquirerFile({ fileName: input.fileName ?? 'extrato.SINTETICO.csv', bytes: input.bytes });
  } catch (error) {
    if (error instanceof CardReconError) return error;
    throw error;
  }
  throw new Error('o leitor aceitou o arquivo');
}

describe('F5-D5: leitor do arquivo do adquirente', () => {
  it('importa o arquivo sintético em centavos (bruto, MDR, antecipação e líquido), com parcelas e datas', () => {
    const parsed = parseAcquirerFile({ fileName: 'vendas-dia.SINTETICO.csv', bytes: fixture('vendas-dia.SINTETICO.csv') });
    expect(parsed.acquirerDocument).toBe(CNPJ);
    expect(parsed.contentSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(parsed.lines).toHaveLength(6);
    expect(parsed.lines[0]).toEqual({
      lineNumber: 2, kind: 'venda', acquirerDocument: CNPJ, merchantCode: 'EC-SINTETICO-01', saleDate: '2026-12-10', nsu: '000111', authorizationCode: 'A11111',
      brand: 'VISA', method: 'debito', installmentNumber: 1, installmentsTotal: 1, grossCents: 10_000, mdrFeeCents: 139, advanceFeeCents: 0, netCents: 9_861,
      expectedDate: '2026-12-11', paidDate: null, cardLast4: '1111',
    });
    expect(parsed.lines.slice(1, 4).map((line) => [line.installmentNumber, line.installmentsTotal, line.grossCents, line.netCents]))
      .toEqual([[1, 3, 3_335, 3_219], [2, 3, 3_333, 3_217], [3, 3, 3_333, 3_217]]);
    const paid = parseAcquirerFile({ fileName: 'liquidacao-d30.SINTETICO.csv', bytes: fixture('liquidacao-d30.SINTETICO.csv') });
    expect(paid.lines[1]).toMatchObject({ kind: 'liquidacao', grossCents: 3_335, mdrFeeCents: 116, advanceFeeCents: 50, netCents: 3_169, paidDate: '2026-12-12' });
    // O mesmo conteúdo = o mesmo SHA-256 (é a chave do "mesmo arquivo duas vezes").
    expect(parseAcquirerFile({ fileName: 'outro-nome.csv', bytes: fixture('vendas-dia.SINTETICO.csv') }).contentSha256).toBe(parsed.contentSha256);
  });

  it('valor só com ponto e 2 casas, convertido por texto (sem ponto flutuante): 0.10 + 0.20 não vira 0.30000000000000004', () => {
    expect([moneyTextToCents('0.10'), moneyTextToCents('0.20'), moneyTextToCents('999999999999.99'), moneyTextToCents('1234.56')]).toEqual([10, 20, 99_999_999_999_999, 123_456]);
    for (const text of ['1,00', '1.0', '1.000', '-1.00', '1e2', ' 1.00', '1.00 ', '1000000000000.00', '']) expect(moneyTextToCents(text), text).toBeNull();
    const sum = parseAcquirerFile({ fileName: 'a.csv', bytes: file(lineWith('valor_bruto', '0.30').replace(';1.39;0.00;98.61;', ';0.10;0.20;0.00;')) });
    expect([sum.lines[0]!.grossCents, sum.lines[0]!.mdrFeeCents, sum.lines[0]!.advanceFeeCents, sum.lines[0]!.netCents]).toEqual([30, 10, 20, 0]);
  });

  it('bruto − MDR − antecipação ≠ líquido (1 centavo) → recusa o arquivo inteiro, com linha e coluna', () => {
    const error = refused({ bytes: file(LINE, lineWith('valor_liquido', '98.60').replace('000111', '000112')) });
    expect(error.code).toBe('CARD_FILE_INVALID');
    expect(error.statusCode).toBe(422);
    expect(error.details).toEqual({ errors: [{ line: 3, column: 'valor_liquido', code: 'LIQUIDO_DIFERENTE_DE_BRUTO_MENOS_TAXAS' }], total: 1 });
  });

  it('o corpus de número de cartão (o MESMO do banco): todo caso "cartão" em qualquer coluna recusa o arquivo e a resposta não repete o valor', () => {
    const { casos } = JSON.parse(readFileSync(new URL('./fixtures/tef/cartao-corpus.SINTETICO.json', import.meta.url), 'utf8')) as { casos: Array<{ caso: string; texto: string; cartao: boolean }> };
    const positives = casos.filter((item) => item.cartao && !/[;\r\n]/u.test(item.texto));
    expect(positives.length).toBeGreaterThan(15);
    const wrong: string[] = [];
    for (const item of positives) {
      for (const column of ['estabelecimento', 'nsu', 'autorizacao', 'bandeira', 'cartao_final', 'data_prevista']) {
        try {
          parseAcquirerFile({ fileName: 'a.csv', bytes: file(lineWith(column, item.texto)) });
          wrong.push(`aceito: ${item.caso} em ${column}`);
        } catch (error) {
          const refusedError = error as CardReconError;
          if (refusedError.code !== 'CARD_FILE_CONTAINS_CARD_NUMBER') wrong.push(`código ${refusedError.code}: ${item.caso} em ${column}`);
          if (JSON.stringify({ message: refusedError.message, details: refusedError.details }).includes(item.texto.trim())) wrong.push(`ecoou: ${item.caso}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    // Os casos "não é cartão" do corpus não disparam o detector (no estabelecimento, onde o formato aceita o que couber).
    for (const item of casos.filter((candidate) => !candidate.cartao && /^[0-9A-Za-z-]{1,40}$/u.test(candidate.texto) && !/^[-]/u.test(candidate.texto))) {
      const error = (() => {
        try {
          parseAcquirerFile({ fileName: 'a.csv', bytes: file(lineWith('estabelecimento', item.texto)) });
          return null;
        } catch (caught) {
          return caught as CardReconError;
        }
      })();
      expect(error?.code, item.caso).not.toBe('CARD_FILE_CONTAINS_CARD_NUMBER');
    }
  });

  it('número de cartão em campo fora do formato, na linha inteira e no nome do arquivo também é recusado (nada é lido além)', () => {
    expect(refused({ bytes: file(lineWith('nsu', '4111 1111 1111 1111')) }).details).toEqual({ line: 2, column: 'nsu' });
    expect(refused({ bytes: file(`${LINE};4111-1111-1111-1111`) }).code).toBe('CARD_FILE_CONTAINS_CARD_NUMBER');
    expect(refused({ bytes: file(LINE), fileName: 'extrato 4111111111111111.csv' }).details).toEqual({ line: 0, column: 'arquivo' });
    // Coluna extra com o cartão: o detector vem ANTES da contagem de colunas.
    expect(refused({ bytes: file(`${LINE};x;5555555555554444`) }).code).toBe('CARD_FILE_CONTAINS_CARD_NUMBER');
  });

  it('fórmula de planilha, aspas, controle, cabeçalho diferente, coluna a mais, tipo, forma, parcela, CNPJ e datas: recusa com o motivo', () => {
    const cases: Array<[string, Uint8Array, string, string]> = [
      ['fórmula', file(lineWith('estabelecimento', '=HYPERLINK("x")')), 'linha', 'CARACTERE_PROIBIDO'],
      ['fórmula sem aspas', file(lineWith('estabelecimento', '=1+1')), 'estabelecimento', 'FORMULA'],
      ['@', file(lineWith('bandeira', '@SUM')), 'bandeira', 'FORMULA'],
      ['controle', file(lineWith('estabelecimento', 'EC\u0007X')), 'linha', 'CARACTERE_PROIBIDO'],
      ['coluna a mais', file(`${LINE};x`), 'linha', 'QUANTIDADE_DE_COLUNAS'],
      ['tipo', file(lineWith('tipo', 'estorno')), 'tipo', 'TIPO_DESCONHECIDO'],
      ['forma', file(lineWith('forma', 'pix')), 'forma', 'FORMA_DESCONHECIDA'],
      ['débito parcelado', file(lineWith('total_parcelas', '2')), 'total_parcelas', 'DEBITO_PARCELADO'],
      ['parcela fora', file(lineWith('forma', 'credito').replace(';1;1;', ';4;3;')), 'parcela', 'FORA_DO_TOTAL'],
      ['CNPJ', file(lineWith('adquirente_cnpj', '12ABC345SINT21')), 'adquirente_cnpj', 'CNPJ_INVALIDO'],
      ['CNPJ com máscara', file(lineWith('adquirente_cnpj', '12.ABC.345/SINT-20')), 'adquirente_cnpj', 'CNPJ_INVALIDO'],
      ['data', file(lineWith('data_venda', '2026-02-30')), 'data_venda', 'DATA_INVALIDA'],
      ['venda já paga', file(lineWith('data_pagamento', '2026-12-11')), 'data_pagamento', 'VENDA_SEM_PREVISAO_OU_JA_PAGA'],
      ['liquidação sem pagamento', file(lineWith('tipo', 'liquidacao')), 'data_pagamento', 'LIQUIDACAO_SEM_DATA_DE_PAGAMENTO'],
      ['final com 5', file(lineWith('cartao_final', '11111')), 'cartao_final', 'SO_4_DIGITOS'],
      ['vírgula', file(lineWith('valor_bruto', '100,00')), 'valor_bruto', 'VALOR_FORA_DO_FORMATO'],
      ['zero', file(lineWith('valor_bruto', '0.00').replace(';1.39;0.00;98.61;', ';0.00;0.00;0.00;')), 'valor_bruto', 'VALOR_ZERO'],
      ['repetida', file(LINE, LINE), 'linha', 'LINHA_REPETIDA'],
    ];
    for (const [label, content, column, code] of cases) {
      const error = refused({ bytes: content });
      expect(error.code, label).toBe('CARD_FILE_INVALID');
      expect((error.details as { errors: Array<{ column: string; code: string }> }).errors[0], label).toMatchObject({ column, code });
    }
    expect((refused({ bytes: bytes(`tipo;outro\n${LINE}\n`) }).details as { errors: unknown[] }).errors[0]).toMatchObject({ code: 'CABECALHO_DIFERENTE' });
    const two = refused({ bytes: file(LINE, lineWith('adquirente_cnpj', '98765432000198').replace('000111', '000999')) });
    expect((two.details as { errors: unknown[] }).errors[0]).toMatchObject({ column: 'adquirente_cnpj', code: 'MAIS_DE_UM_ADQUIRENTE' });
  });

  it('limites: arquivo vazio, só cabeçalho, UTF-8 inválido, acima de 5 MiB e nome fora do formato; BOM e CRLF aceitos', () => {
    expect((refused({ bytes: new Uint8Array() }).details as { errors: unknown[] }).errors[0]).toMatchObject({ code: 'ARQUIVO_VAZIO' });
    expect((refused({ bytes: bytes(`${HEADER}\n`) }).details as { errors: unknown[] }).errors[0]).toMatchObject({ code: 'SEM_LINHAS' });
    expect((refused({ bytes: new Uint8Array([0xff, 0xfe, 0x41]) }).details as { errors: unknown[] }).errors[0]).toMatchObject({ code: 'UTF8_INVALIDO' });
    const big = refused({ bytes: new Uint8Array(ACQUIRER_FILE_MAX_BYTES + 1).fill(0x41) });
    expect([big.code, big.statusCode]).toEqual(['CARD_FILE_TOO_LARGE', 422]);
    expect(refused({ bytes: file(LINE), fileName: '../etc/x.csv' }).code).toBe('CARD_FILE_INVALID');
    const withBom = parseAcquirerFile({ fileName: 'a.csv', bytes: bytes(`\ufeff${HEADER}\r\n${LINE}\r\n`) });
    expect(withBom.lines).toHaveLength(1);
  });

  it('mensagens em português, sem palavra em inglês', () => {
    const ENGLISH = /\b(the|is|was|not|already|required|invalid)\b/iu;
    for (const code of ['CARD_FILE_INVALID', 'CARD_FILE_TOO_LARGE', 'CARD_FILE_CONTAINS_CARD_NUMBER', 'CARD_FILE_ALREADY_IMPORTED'] as const) {
      expect(new CardReconError(code).message, code).not.toMatch(ENGLISH);
    }
  });
});
