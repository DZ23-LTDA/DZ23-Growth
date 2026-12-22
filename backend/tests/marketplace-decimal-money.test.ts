import { describe, expect, it } from 'vitest';

import { decimalToCents, MarketplaceMoneyError, moneyToCents, type MarketplaceMoneyFormat } from '../api/src/marketplaces/decimal-money.js';

/*
 * F7-A6 (REQ-F7-039, ADR-0001): cada loja manda dinheiro de um jeito (texto, número com ponto ou centavos). O formato é
 * declarado por loja, nunca adivinhado, e a conta nunca passa por ponto flutuante.
 */
const codeOf = (run: () => unknown): string => {
  try {
    return `ACEITO:${String(run())}`;
  } catch (error) {
    expect(error).toBeInstanceOf(MarketplaceMoneyError);
    return (error as MarketplaceMoneyError).code;
  }
};

describe('F7-A6: valor em texto decimal → centavos', () => {
  it.each([
    ['199.9', 19_990], ['199.90', 19_990], ['0.07', 7], ['0', 0], ['0.00', 0], ['49.90', 4_990], ['62935.86', 6_293_586],
    // Multiplicar por 100 em ponto flutuante erra em vários destes: 1.1 → 110.00000000000001; 0.29 → 28.999999999999996.
    ['1.1', 110], ['0.29', 29], ['1.15', 115], ['8.2', 820], ['19.99', 1_999], ['4.35', 435], ['1.01', 101], ['16.08', 1_608],
    ['999999999999.99', 99_999_999_999_999],
  ])('%s → %i', (text, cents) => {
    expect(decimalToCents(text)).toBe(cents);
  });

  it.each(['1.005', '199.900', '0.001'])('%s tem mais de 2 casas e é recusado, nunca arredondado', (text) => {
    expect(codeOf(() => decimalToCents(text))).toBe('MARKETPLACE_MONEY_PRECISION');
  });

  it.each([
    '', ' ', '1e3', '-1', '-0.01', '+1', '1,50', '1.234,56', '1,234.56', 'R$ 10.00', '10.', '.5', ' 10.00', '10.00 ', '10.00\n', 'NaN', 'Infinity', '0x10',
    '１０.００', '1000000000000.00',
  ])('"%s" é recusado', (text) => {
    expect(codeOf(() => decimalToCents(text))).toBe('MARKETPLACE_MONEY_INVALID');
  });

  it.each([199.9, null, undefined, {}, ['1.00'], true])('o que não é texto é recusado (%s)', (value) => {
    expect(codeOf(() => decimalToCents(value as string))).toBe('MARKETPLACE_MONEY_INVALID');
  });

  it('a mensagem do erro não repete o valor recebido', () => {
    let message = '';
    try {
      decimalToCents('segredo-ou-dado-123');
    } catch (error) {
      message = `${(error as Error).message} ${String((error as Error).cause)}`;
    }
    expect(message).toMatch(/\S/u);
    expect(message).not.toContain('segredo-ou-dado');
  });
});

describe('F7-A6: o formato é o declarado pela loja', () => {
  it.each<[unknown, MarketplaceMoneyFormat, number]>([
    ['199.90', 'texto_decimal', 19_990],
    [199.9, 'numero_decimal', 19_990], [0.07, 'numero_decimal', 7], [1.1, 'numero_decimal', 110], [0.29, 'numero_decimal', 29], [235.76, 'numero_decimal', 23_576],
    [36, 'numero_decimal', 3_600], [999_999_999_999.99, 'numero_decimal', 99_999_999_999_999],
    [19_990, 'centavos_inteiros', 19_990], [0, 'centavos_inteiros', 0],
  ])('%s em %s → %i', (value, format, cents) => {
    expect(moneyToCents(value, format)).toBe(cents);
  });

  it.each<[unknown, MarketplaceMoneyFormat, string]>([
    // Trocar o formato erraria por 100 vezes: a divergência é recusada.
    [19_990, 'texto_decimal', 'MARKETPLACE_MONEY_INVALID'],
    ['19990', 'centavos_inteiros', 'MARKETPLACE_MONEY_INVALID'],
    ['199.90', 'numero_decimal', 'MARKETPLACE_MONEY_INVALID'],
    [199.9, 'centavos_inteiros', 'MARKETPLACE_MONEY_INVALID'],
    [0.1 + 0.2, 'numero_decimal', 'MARKETPLACE_MONEY_PRECISION'],
    [1.005, 'numero_decimal', 'MARKETPLACE_MONEY_PRECISION'],
    [1e21, 'numero_decimal', 'MARKETPLACE_MONEY_INVALID'], [1e-7, 'numero_decimal', 'MARKETPLACE_MONEY_INVALID'],
    [Number.NaN, 'numero_decimal', 'MARKETPLACE_MONEY_INVALID'], [Number.POSITIVE_INFINITY, 'numero_decimal', 'MARKETPLACE_MONEY_INVALID'],
    [-1, 'numero_decimal', 'MARKETPLACE_MONEY_INVALID'], [-1, 'centavos_inteiros', 'MARKETPLACE_MONEY_INVALID'],
    [100_000_000_000_000, 'centavos_inteiros', 'MARKETPLACE_MONEY_INVALID'],
    [null, 'texto_decimal', 'MARKETPLACE_MONEY_INVALID'],
  ])('%s em %s → %s', (value, format, code) => {
    expect(codeOf(() => moneyToCents(value, format))).toBe(code);
  });

  it('negativo só entra onde a função pede (estorno no repasse)', () => {
    expect(moneyToCents('-12.97', 'texto_decimal', { signed: true })).toBe(-1_297);
    expect(moneyToCents(-12.97, 'numero_decimal', { signed: true })).toBe(-1_297);
    expect(moneyToCents(-1_297, 'centavos_inteiros', { signed: true })).toBe(-1_297);
    expect(Object.is(moneyToCents('-0.00', 'texto_decimal', { signed: true }), 0)).toBe(true);
    expect(Object.is(moneyToCents(-0, 'numero_decimal'), 0)).toBe(true);
  });

  it('todo valor de 0,00 a 1.000,00 chega igual por texto, número e centavos', () => {
    const wrong: string[] = [];
    for (let cents = 0; cents <= 100_000; cents += 1) {
      const text = `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
      const same = moneyToCents(text, 'texto_decimal') === cents && moneyToCents(JSON.parse(text), 'numero_decimal') === cents && moneyToCents(cents, 'centavos_inteiros') === cents;
      if (!same) wrong.push(text);
    }
    expect(wrong).toEqual([]);
  });
});
