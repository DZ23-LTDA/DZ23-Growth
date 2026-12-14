import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  assertQtyMilli,
  InventoryMathError,
  MAX_FACTOR4,
  MAX_QTY_MILLI,
  multiplyQty,
  numericToQtyMilli,
  parseQuantity,
  parseQuantityMachine,
  QTY_SCALE,
  quantityToDecimalString,
} from '../shared/src/quantity.js';

/*
 * F5-A5 (ADR-0007, decisão 2 do plano da F5): quantidade com 3 casas — `numeric(15,3)` no banco e inteiro em
 * MILÉSIMOS no TypeScript (`*QtyMilli`). Nenhum float participa; nada é arredondado em silêncio (mais de 3 casas
 * na entrada → erro). A única multiplicação que arredonda é a do fator de 4 casas (kit/ficha técnica), pela NBR 5891.
 */

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(InventoryMathError);
    return (error as InventoryMathError).code;
  }
  return 'NO_ERROR';
}

/** O erro que `run` lança (quem chama confere antes com `toThrow` ou pelo código). */
function errorOf(run: () => unknown): InventoryMathError {
  try {
    run();
  } catch (error) {
    return error as InventoryMathError;
  }
  throw new Error('esperava erro');
}

describe('QTY_SCALE e limite', () => {
  it('a escala é milésimos e o limite é o do numeric(15,3) (abaixo do inteiro seguro)', () => {
    expect(QTY_SCALE).toBe(1000);
    expect(MAX_QTY_MILLI).toBe(999_999_999_999_999);
    expect(MAX_QTY_MILLI).toBeLessThan(Number.MAX_SAFE_INTEGER);
  });
});

describe('assertQtyMilli', () => {
  it('devolve o inteiro seguro ≥ 0 (zero sem sinal)', () => {
    expect(assertQtyMilli(1500)).toBe(1500);
    expect(assertQtyMilli(0)).toBe(0);
    expect(Object.is(assertQtyMilli(-0), 0)).toBe(true);
    expect(assertQtyMilli(MAX_QTY_MILLI)).toBe(MAX_QTY_MILLI);
  });

  it('recusa fração, negativo, NaN, infinito, acima do limite e não-número com INVENTORY_QUANTITY_INVALID', () => {
    for (const value of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, MAX_QTY_MILLI + 1, Number.MAX_SAFE_INTEGER + 2, '10' as unknown as number]) {
      expect(codeOf(() => assertQtyMilli(value))).toBe('INVENTORY_QUANTITY_INVALID');
    }
  });

  it('leva o nome do campo e a mensagem em português', () => {
    expect(() => assertQtyMilli(-5, 'qtyMilli')).toThrow(InventoryMathError);
    const error = errorOf(() => assertQtyMilli(-5, 'qtyMilli'));
    expect(error.field).toBe('qtyMilli');
    expect(error.message).toMatch(/quantidade/iu);
  });
});

describe('parseQuantity', () => {
  it("parseQuantity('1,5') === 1500", () => {
    expect(parseQuantity('1,5')).toBe(1500);
  });

  it('a vírgula é o separador decimal da tela (R-F5-07)', () => {
    expect(parseQuantity('0,001')).toBe(1);
    expect(parseQuantity('12')).toBe(12000);
    expect(parseQuantity(' 2,25 ')).toBe(2250);
    expect(parseQuantity('0')).toBe(0);
    // Os antigos '1.500' → 1500 e '0.001' → 1 agora são do parser de máquina (parseQuantityMachine, abaixo).
    expect(parseQuantityMachine('1.500')).toBe(1500);
    expect(parseQuantityMachine('0.001')).toBe(1);
  });

  it("R-F5-07: qualquer ponto na tela é recusado e a mensagem diz 'use vírgula para decimais' ('1.500' nunca vira 1,5 calado)", () => {
    for (const text of ['1.500', '1.5', '0.001', '1.000,5', '1.000']) {
      expect(() => parseQuantity(text), text).toThrow(InventoryMathError);
      const error = errorOf(() => parseQuantity(text));
      expect(error.code, text).toBe('INVENTORY_QUANTITY_INVALID');
      expect(error.message, text).toMatch(/use vírgula para decimais/iu);
    }
  });

  it('zeros além da 3ª casa não perdem nada e são aceitos', () => {
    expect(parseQuantity('1,5000')).toBe(1500);
  });

  it("parseQuantity('0,0005') lança: mais de 3 casas nunca é arredondado calado", () => {
    expect(codeOf(() => parseQuantity('0,0005'))).toBe('INVENTORY_QUANTITY_PRECISION');
    expect(codeOf(() => parseQuantity('1,2345'))).toBe('INVENTORY_QUANTITY_PRECISION');
  });

  it('recusa formato ambíguo ou inválido (milhar, sinal, vazio, letras, dois separadores)', () => {
    for (const text of ['', '  ', '-1', '+1', 'abc', '1.234,5', '1,234.5', '1.000.000', '1,', ',5', '1e3', 'R$ 1', '١']) {
      expect(codeOf(() => parseQuantity(text))).toBe('INVENTORY_QUANTITY_INVALID');
    }
    expect(codeOf(() => parseQuantity(15 as unknown as string))).toBe('INVENTORY_QUANTITY_INVALID');
  });

  it('acima do limite do numeric(15,3) → INVENTORY_QUANTITY_INVALID', () => {
    expect(parseQuantity('999999999999,999')).toBe(MAX_QTY_MILLI);
    expect(codeOf(() => parseQuantity('1000000000000'))).toBe('INVENTORY_QUANTITY_INVALID');
  });
});

describe('parseQuantityMachine (XML, CSV, API: ponto decimal, até 4 casas, sem perda — R-F5-07)', () => {
  it('ponto decimal com até 4 casas, conferindo que nada se perde ao ir para milésimos', () => {
    expect(parseQuantityMachine('1.5000')).toBe(1500);
    expect(parseQuantityMachine('1.2340')).toBe(1234);
    expect(parseQuantityMachine('1.5')).toBe(1500);
    expect(parseQuantityMachine('12')).toBe(12000);
    expect(parseQuantityMachine('0.0010')).toBe(1);
    expect(parseQuantityMachine('999999999999.999')).toBe(MAX_QTY_MILLI);
  });

  it("4ª casa diferente de zero → INVENTORY_QUANTITY_PRECISION ('1.2345' perderia 0,0005)", () => {
    expect(codeOf(() => parseQuantityMachine('1.2345'))).toBe('INVENTORY_QUANTITY_PRECISION');
    expect(codeOf(() => parseQuantityMachine('0.0005'))).toBe('INVENTORY_QUANTITY_PRECISION');
  });

  it('recusa vírgula, milhar, mais de 4 casas, sinal, notação científica, espaço interno e vazio', () => {
    for (const text of ['1,5', '1.000,5', '1,000.5', '1.000.000', '1.50000', '-1', '+1', '1e3', '1E3', '.5', '1.', '', ' ', '1 5', 'abc', '١']) {
      expect(codeOf(() => parseQuantityMachine(text)), text).toBe('INVENTORY_QUANTITY_INVALID');
    }
    expect(codeOf(() => parseQuantityMachine(15 as unknown as string))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => parseQuantityMachine('1000000000000'))).toBe('INVENTORY_QUANTITY_INVALID');
  });

  it('a mensagem é em português e diz que o arquivo usa ponto decimal', () => {
    const error = errorOf(() => parseQuantityMachine('1,5'));
    expect(error.message).toMatch(/ponto/iu);
    expect(error.message).toMatch(/quantidade/iu);
  });
});

describe('quantityToDecimalString', () => {
  it('1500 → "1.500" (texto para o numeric(15,3))', () => {
    expect(quantityToDecimalString(1500)).toBe('1.500');
    expect(quantityToDecimalString(1)).toBe('0.001');
    expect(quantityToDecimalString(0)).toBe('0.000');
    expect(quantityToDecimalString(15250)).toBe('15.250');
    expect(quantityToDecimalString(MAX_QTY_MILLI)).toBe('999999999999.999');
  });

  it('aceita sinal (o movimento do razão é com sinal) e não devolve "-0"', () => {
    expect(quantityToDecimalString(-1500)).toBe('-1.500');
    expect(quantityToDecimalString(-1)).toBe('-0.001');
    expect(quantityToDecimalString(-0)).toBe('0.000');
  });

  it('recusa fração e o que não cabe no numeric(15,3)', () => {
    for (const value of [1.5, Number.NaN, MAX_QTY_MILLI + 1, -(MAX_QTY_MILLI + 1)]) {
      expect(codeOf(() => quantityToDecimalString(value))).toBe('INVENTORY_QUANTITY_INVALID');
    }
  });
});

describe('numericToQtyMilli', () => {
  it("numericToQtyMilli('15.250') === 15250 (leitura do banco, sem float)", () => {
    expect(numericToQtyMilli('15.250')).toBe(15250);
  });

  it('aceita inteiro, menos casas, zeros a mais e sinal (movimento com sinal)', () => {
    expect(numericToQtyMilli('15')).toBe(15000);
    expect(numericToQtyMilli('15.2')).toBe(15200);
    expect(numericToQtyMilli('0.001')).toBe(1);
    expect(numericToQtyMilli('15.2500')).toBe(15250);
    expect(numericToQtyMilli('-3.000')).toBe(-3000);
    expect(Object.is(numericToQtyMilli('-0.000'), 0)).toBe(true);
    expect(numericToQtyMilli('999999999999.999')).toBe(MAX_QTY_MILLI);
  });

  it('volta exatamente o que quantityToDecimalString escreveu (ida e volta)', () => {
    for (const value of [0, 1, 999, 1000, 1001, 15250, -7, MAX_QTY_MILLI, -MAX_QTY_MILLI]) {
      expect(numericToQtyMilli(quantityToDecimalString(value))).toBe(value === 0 ? 0 : value);
    }
  });

  it('casa fracionada além do milésimo → INVENTORY_QUANTITY_PRECISION; formato estranho → INVENTORY_QUANTITY_INVALID', () => {
    expect(codeOf(() => numericToQtyMilli('1.0005'))).toBe('INVENTORY_QUANTITY_PRECISION');
    for (const text of ['', '1,5', 'abc', '1e3', '.5', '1.', '1000000000000.000']) {
      expect(codeOf(() => numericToQtyMilli(text))).toBe('INVENTORY_QUANTITY_INVALID');
    }
    expect(codeOf(() => numericToQtyMilli(null as unknown as string))).toBe('INVENTORY_QUANTITY_INVALID');
  });
});

describe('multiplyQty (fator de 4 casas → 3 casas pela NBR 5891)', () => {
  it('multiplyQty(1000, 3333) === 333 (1 × 0,3333 = 0,3333 → 0,333)', () => {
    expect(multiplyQty(1000, 3333)).toBe(333);
  });

  it('multiplyQty(1500, 3333) === 500 (1,5 × 0,3333 = 0,49995 → 0,500 pela NBR 5891: 499,95 → 500)', () => {
    expect(multiplyQty(1500, 3333)).toBe(500);
  });

  it('empate exato fica par (NBR 5891) e fator inteiro não arredonda', () => {
    // 1 × 0,0005 = 0,0005 → 0,000 (empate, 0 é par); 3 × 0,0005 = 0,0015 → 0,002 (empate, 1 é ímpar → sobe).
    expect(multiplyQty(1000, 5)).toBe(0);
    expect(multiplyQty(3000, 5)).toBe(2);
    expect(multiplyQty(2500, 20000)).toBe(5000);
    expect(multiplyQty(0, 3333)).toBe(0);
    expect(multiplyQty(1234, 0)).toBe(0);
  });

  it('produto intermediário acima de 2^53 é exato (BigInt por dentro)', () => {
    // 999.999.999.999,999 × 0,9999: o produto em milésimos×10⁴ (9.998.999.999.999.990.001) passa de 2^53;
    // ÷ 10⁴ = 999.899.999.999.999,0001 milésimos → 999.899.999.999.999 (descartado < meio).
    expect(BigInt(MAX_QTY_MILLI) * 9999n).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER));
    expect(multiplyQty(MAX_QTY_MILLI, 9999)).toBe(999_899_999_999_999);
    // 999.999.999.999,999 × 0,0001 = 99.999.999.999,9999 milésimos → 100.000.000.000 (sobe).
    expect(multiplyQty(MAX_QTY_MILLI, 1)).toBe(100_000_000_000);
  });

  it('recusa quantidade/fator inválidos e resultado acima do limite', () => {
    expect(codeOf(() => multiplyQty(-1, 10000))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => multiplyQty(1.5, 10000))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => multiplyQty(1000, -1))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => multiplyQty(1000, 0.5))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => multiplyQty(MAX_QTY_MILLI, 20000))).toBe('INVENTORY_QUANTITY_INVALID');
  });

  it('fator acima do teto do numeric(14,4) (MAX_FACTOR4 = 9.999.999.999,9999) → INVENTORY_QUANTITY_INVALID no campo factor4', () => {
    expect(MAX_FACTOR4).toBe(99_999_999_999_999);
    expect(multiplyQty(1, MAX_FACTOR4)).toBe(10_000_000_000);
    expect(codeOf(() => multiplyQty(0, MAX_FACTOR4 + 1))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => multiplyQty(1, Number.MAX_SAFE_INTEGER))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(errorOf(() => multiplyQty(1, MAX_FACTOR4 + 1)).field).toBe('factor4');
  });
});

describe('comentário do arquivo coerente com R-F5-07', () => {
  it('não diz mais que o ponto é decimal na tela', () => {
    const source = readFileSync(new URL('../shared/src/quantity.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/"1\.500" → 1500/u);
    expect(source).not.toMatch(/vírgula ou ponto\) é SEMPRE o decimal/u);
    expect(source).toMatch(/parseQuantityMachine/u);
  });
});
