import { describe, expect, it } from 'vitest';

import {
  bpToPercentString,
  centsToDecimalString,
  dateToBrString,
  protectText,
  percentText,
  qtyMilliToDecimalString,
  ReportExportError,
} from '../api/src/reports/export/cells.js';

/*
 * F6-A5: células tipadas da exportação. Dinheiro em centavos inteiros vira texto decimal por divisão
 * inteira e resto (nunca `cents / 100`), quantidade em milésimos, percentual em pontos-base, e a
 * proteção contra injeção de fórmula vale só para texto. Valores SINTETICO fechados à mão no plano.
 */

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof ReportExportError ? error.code : `outro:${String(error)}`;
  }
  return undefined;
}

describe('centsToDecimalString', () => {
  it('formata centavos com vírgula e com ponto, sem separador de milhar', () => {
    expect(centsToDecimalString(-123456, ',')).toBe('-1234,56');
    expect(centsToDecimalString(5, ',')).toBe('0,05');
    expect(centsToDecimalString(-5, ',')).toBe('-0,05');
    expect(centsToDecimalString(100000000, '.')).toBe('1000000.00');
    expect(centsToDecimalString(0, ',')).toBe('0,00');
    expect(centsToDecimalString(-0, ',')).toBe('0,00');
    expect(centsToDecimalString(100, ',')).toBe('1,00');
  });

  it('o maior inteiro seguro sai exato (sem arredondar pelo ponto flutuante)', () => {
    expect(centsToDecimalString(Number.MAX_SAFE_INTEGER, ',')).toBe('90071992547409,91');
    expect(centsToDecimalString(-Number.MAX_SAFE_INTEGER, '.')).toBe('-90071992547409.91');
  });

  it('valor fora do inteiro seguro ou fracionário lança REPORT_VALUE_UNSAFE', () => {
    expect(codeOf(() => centsToDecimalString(2 ** 53, ','))).toBe('REPORT_VALUE_UNSAFE');
    expect(codeOf(() => centsToDecimalString(1.5, ','))).toBe('REPORT_VALUE_UNSAFE');
    expect(codeOf(() => centsToDecimalString(Number.NaN, ','))).toBe('REPORT_VALUE_UNSAFE');
    expect(codeOf(() => centsToDecimalString(Number.POSITIVE_INFINITY, ','))).toBe('REPORT_VALUE_UNSAFE');
  });
});

describe('qtyMilliToDecimalString e bpToPercentString', () => {
  it('milésimos com três casas', () => {
    expect(qtyMilliToDecimalString(1500, ',')).toBe('1,500');
    expect(qtyMilliToDecimalString(1, ',')).toBe('0,001');
    expect(qtyMilliToDecimalString(-2500, '.')).toBe('-2.500');
  });

  it('pontos-base viram percentual com duas casas', () => {
    expect(bpToPercentString(2000, ',')).toBe('20,00');
    expect(bpToPercentString(-6667, ',')).toBe('-66,67');
    expect(bpToPercentString(1, ',')).toBe('0,01');
    expect(bpToPercentString(10000, '.')).toBe('100.00');
  });

  it('FIX-W10: percentual em texto é um só (tela, PDF, conferência): milhar com ponto e espaço antes do %', () => {
    expect(percentText(6667)).toBe('66,67 %');
    expect(percentText(-6667)).toBe('-66,67 %');
    expect(percentText(0)).toBe('0,00 %');
    expect(percentText(12345678)).toBe('123.456,78 %');
    expect(codeOf(() => percentText(0.5))).toBe('REPORT_VALUE_UNSAFE');
  });

  it('também recusam valor inseguro', () => {
    expect(codeOf(() => qtyMilliToDecimalString(2 ** 53, ','))).toBe('REPORT_VALUE_UNSAFE');
    expect(codeOf(() => bpToPercentString(0.5, ','))).toBe('REPORT_VALUE_UNSAFE');
  });
});

describe('protectText', () => {
  it('texto que começa com =, +, -, @, TAB ou CR ganha aspa simples', () => {
    expect(protectText('=SOMA(A1)')).toBe("'=SOMA(A1)");
    expect(protectText('+5511999990000')).toBe("'+5511999990000");
    expect(protectText('-desconto')).toBe("'-desconto");
    expect(protectText('@cmd')).toBe("'@cmd");
    expect(protectText('\t=1')).toBe("'\t=1");
    expect(protectText('\r=1')).toBe("'\r=1");
  });

  it('texto comum fica igual', () => {
    expect(protectText('Ana')).toBe('Ana');
    expect(protectText('')).toBe('');
    expect(protectText('Cliente SINTETICO = 1')).toBe('Cliente SINTETICO = 1');
  });
});

describe('dateToBrString', () => {
  it('data de negócio AAAA-MM-DD vira DD/MM/AAAA', () => {
    expect(dateToBrString('2026-12-21')).toBe('21/12/2026');
    expect(dateToBrString('2024-02-29')).toBe('29/02/2024');
  });

  it('data inválida lança REPORT_EXPORT_CELL_TYPE', () => {
    expect(codeOf(() => dateToBrString('2026-02-30'))).toBe('REPORT_EXPORT_CELL_TYPE');
    expect(codeOf(() => dateToBrString('21/12/2026'))).toBe('REPORT_EXPORT_CELL_TYPE');
    expect(codeOf(() => dateToBrString('2026-12-21T00:00:00Z'))).toBe('REPORT_EXPORT_CELL_TYPE');
  });
});
