import { describe, expect, it } from 'vitest';

import {
  applyEntry,
  applyOutflow,
  applyValuedOutflow,
  averageUnitCostDisplay,
  EMPTY_STOCK_POSITION,
  outflowValue,
  proportionalValue,
  surplusValue,
  type StockPosition,
} from '../shared/src/inventory-math.js';
import { InventoryMathError, MAX_QTY_MILLI } from '../shared/src/quantity.js';

/*
 * F5-A5 (ADR-0007 §3–§4; decisões 3 e 4 do plano da F5): custo médio ponderado móvel por empresa e produto,
 * guardado como VALOR TOTAL em centavos (nunca custo unitário gravado).
 *   entrada: valor += valorEntrada; qtd += qtdEntrada
 *   saída:   valorSaída = qtd == qtdSaída ? valor : divideRoundHalfEven(valor × qtdSaída, qtd)   (NBR 5891)
 * Quantidade em milésimos (10,000 = 10000); valor em centavos (R$ 100,00 = 10000).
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

/** O erro que `run` lança (quem chama confere antes com `toThrow`). */
function errorOf(run: () => unknown): InventoryMathError {
  try {
    run();
  } catch (error) {
    return error as InventoryMathError;
  }
  throw new Error('esperava erro');
}

const pos = (qtyMilli: number, valueCents: number): StockPosition => ({ qtyMilli, valueCents });
/** Valor com sinal de uma saída (o movimento grava −valor); `0` sem o `-0` do JavaScript. */
const signedOut = (valueCents: number): number => 0 - valueCents;

/** Sequência que termina numa operação; devolve o saldo final e o valor (com sinal) da última operação. */
type CaseResult = { final: StockPosition; last: number };

const case1 = (): CaseResult => ({ final: applyEntry(EMPTY_STOCK_POSITION, 10000, 10000), last: 10000 });
const case2 = (): CaseResult => ({ final: applyEntry(case1().final, 10000, 12000), last: 12000 });
const case3 = (): CaseResult => {
  const out = applyOutflow(case2().final, 5000);
  return { final: out.pos, last: signedOut(out.valueCents) };
};

const ADR_0007_CASES: Array<[number, string, () => CaseResult, StockPosition, number]> = [
  [1, 'entra 10,000 a R$ 100,00', case1, pos(10000, 10000), 10000],
  [2, '(1) + entra 10,000 a R$ 120,00', case2, pos(20000, 22000), 12000],
  [3, '(2) + sai 5,000', case3, pos(15000, 16500), -5500],
  [4, '(3) + estorno da saída (3) pelo valor exato', () => {
    const exit = case3();
    return { final: applyEntry(exit.final, 5000, -exit.last), last: -exit.last };
  }, pos(20000, 22000), 5500],
  [5, 'entra 3,000 a R$ 10,00; sai 1,000 (333,33… → 333)', () => {
    const out = applyOutflow(applyEntry(EMPTY_STOCK_POSITION, 3000, 1000), 1000);
    return { final: out.pos, last: signedOut(out.valueCents) };
  }, pos(2000, 667), -333],
  [6, '(5) + sai 2,000 (zera e leva o resto)', () => {
    const five = applyOutflow(applyEntry(EMPTY_STOCK_POSITION, 3000, 1000), 1000).pos;
    const out = applyOutflow(five, 2000);
    return { final: out.pos, last: signedOut(out.valueCents) };
  }, pos(0, 0), -667],
  [7, 'entra 3,000 a R$ 10,00; sai 1,500 (500 exato)', () => {
    const out = applyOutflow(applyEntry(EMPTY_STOCK_POSITION, 3000, 1000), 1500);
    return { final: out.pos, last: signedOut(out.valueCents) };
  }, pos(1500, 500), -500],
  [8, 'entra 0,005 a R$ 0,01; sai 0,001 (0,2 centavo → 0)', () => {
    const out = applyOutflow(applyEntry(EMPTY_STOCK_POSITION, 5, 1), 1);
    return { final: out.pos, last: signedOut(out.valueCents) };
  }, pos(4, 1), 0],
  [9, '(2) + devolução de compra de 5,000 da entrada de R$ 120,00 (custo da entrada)', () => {
    const value = proportionalValue(12000, 10000, 5000, 0, 0);
    const out = applyValuedOutflow(case2().final, 5000, value);
    expect(out.costDifferenceCents).toBe(0);
    return { final: out.pos, last: signedOut(out.valueCents) };
  }, pos(15000, 16000), -6000],
  [10, '(3) + devolução parcial de venda de 2,000 da saída (3)', () => {
    const exit = case3();
    const value = proportionalValue(-exit.last, 5000, 2000, 0, 0);
    return { final: applyEntry(exit.final, 2000, value), last: value };
  }, pos(17000, 18700), 2200],
  [11, 'transferência de 5,000 de D1 para D2 depois de (2): empresa sem mudança, 0 líquido', () => {
    const start = case2().final;
    const out = applyOutflow(start, 5000);
    const back = applyEntry(out.pos, 5000, out.valueCents);
    expect(out.valueCents).toBe(5500);
    return { final: back, last: -out.valueCents + out.valueCents };
  }, pos(20000, 22000), 0],
  [12, 'ajuste de inventário: contado 18,000 com (2)', () => {
    const out = applyOutflow(case2().final, 20000 - 18000);
    return { final: out.pos, last: signedOut(out.valueCents) };
  }, pos(18000, 19800), -2200],
];

describe('tabela de 12 casos da ADR-0007 (valores fechados à mão)', () => {
  it.each(ADR_0007_CASES)('caso %i: %s', (_number, _label, run, expectedFinal, expectedLast) => {
    const result = run();
    expect(result.final).toEqual(expectedFinal);
    expect(result.last).toBe(expectedLast);
  });
});

describe('saída', () => {
  it('saída maior que o saldo lança INVENTORY_INSUFFICIENT_STOCK', () => {
    expect(codeOf(() => outflowValue(pos(1000, 500), 1001))).toBe('INVENTORY_INSUFFICIENT_STOCK');
    expect(codeOf(() => applyOutflow(pos(1000, 500), 1001))).toBe('INVENTORY_INSUFFICIENT_STOCK');
    expect(codeOf(() => applyOutflow(EMPTY_STOCK_POSITION, 1))).toBe('INVENTORY_INSUFFICIENT_STOCK');
    expect(codeOf(() => applyValuedOutflow(pos(1000, 500), 1001, 10))).toBe('INVENTORY_INSUFFICIENT_STOCK');
  });

  it('a mensagem de saldo insuficiente é em português e diz o saldo EM MÃOS (não "disponível") e a próxima ação', () => {
    const run = () => applyOutflow(pos(1500, 500), 2000);
    expect(run).toThrow(InventoryMathError);
    const message = errorOf(run).message;
    expect(message).toContain('1,500');
    expect(message).toContain('2,000');
    expect(message).toMatch(/entrada/iu);
    // A posição aqui é o saldo físico; o disponível (em mãos − reservado) é conta do razão (B2), não desta função.
    expect(message).toMatch(/em mãos 1,500/iu);
    expect(message).not.toMatch(/disponível/iu);
  });

  it('empate exato na saída pelo médio fica no par (NBR 5891)', () => {
    // 2,000 por R$ 0,05; sai 1,000: 5 × 1000 / 2000 = 2,5 centavos → empate → 2 (par).
    expect(applyOutflow(pos(2000, 5), 1000)).toEqual({ pos: pos(1000, 3), valueCents: 2 });
    // 2,000 por R$ 0,07; sai 1,000: 7 × 1000 / 2000 = 3,5 centavos → empate → 4 (par).
    expect(applyOutflow(pos(2000, 7), 1000)).toEqual({ pos: pos(1000, 3), valueCents: 4 });
  });

  it('outflowValue e applyOutflow devolvem o mesmo valor (positivo: o que SAI do estoque)', () => {
    const start = pos(3000, 1000);
    expect(outflowValue(start, 1000)).toBe(333);
    expect(applyOutflow(start, 1000).valueCents).toBe(333);
  });

  it('a saída nunca leva mais que o valor do estoque e nunca deixa valor negativo (custo zero também)', () => {
    expect(applyOutflow(pos(3000, 0), 1000)).toEqual({ pos: pos(2000, 0), valueCents: 0 });
    expect(applyOutflow(pos(3, 2), 2)).toEqual({ pos: pos(1, 1), valueCents: 1 });
    expect(applyOutflow(pos(3, 1), 2)).toEqual({ pos: pos(1, 0), valueCents: 1 });
  });

  it('não muda a posição recebida (função pura)', () => {
    const start = pos(20000, 22000);
    applyOutflow(start, 5000);
    applyEntry(start, 1000, 1000);
    expect(start).toEqual(pos(20000, 22000));
  });
});

describe('entrada seguida de estorno devolve o valor exato', () => {
  it('saída + estorno pelo valor exato volta à posição de antes, em qualquer proporção', () => {
    const starts = [pos(3000, 1000), pos(7, 5), pos(20000, 22000), pos(999_999, 1_234_567), pos(MAX_QTY_MILLI, Number.MAX_SAFE_INTEGER)];
    for (const start of starts) {
      for (const share of [1, 2, 3, 7]) {
        const qty = Math.max(1, Math.floor(start.qtyMilli / share));
        const out = applyOutflow(start, qty);
        expect(applyEntry(out.pos, qty, out.valueCents)).toEqual(start);
      }
    }
  });

  it('entrada + devolução da mesma entrada pelo custo dela volta à posição de antes', () => {
    const start = pos(20000, 22000);
    const afterEntry = applyEntry(start, 4000, 4700);
    const out = applyValuedOutflow(afterEntry, 4000, proportionalValue(4700, 4000, 4000, 0, 0));
    expect(out.pos).toEqual(start);
    expect(out.valueCents).toBe(4700);
    expect(out.costDifferenceCents).toBe(0);
  });
});

describe('proportionalValue (devolução parcial: a última parte leva o resto)', () => {
  it('proportionalValue: três devoluções de 1,000 de uma saída de 3,000 por R$ 10,00 somam exatamente 1000', () => {
    const first = proportionalValue(1000, 3000, 1000, 0, 0);
    const second = proportionalValue(1000, 3000, 1000, 1000, first);
    const third = proportionalValue(1000, 3000, 1000, 2000, first + second);
    expect([first, second, third]).toEqual([333, 333, 334]);
    expect(first + second + third).toBe(1000);
  });

  it('a parte do meio é limitada ao que ainda resta (a soma nunca passa do original nem deixa a última negativa)', () => {
    // Saída de 0,007 por 5 centavos devolvida de 0,001 em 0,001: 5/7 = 0,71… → 1 por parte; depois da 5ª parte
    // não resta valor, então a 6ª devolve 0 e a 7ª (última) leva o resto = 0. Soma = 5, nunca 6 ou 7.
    const parts: number[] = [];
    let returnedQty = 0;
    let returnedValue = 0;
    for (let index = 0; index < 7; index += 1) {
      const part = proportionalValue(5, 7, 1, returnedQty, returnedValue);
      parts.push(part);
      returnedQty += 1;
      returnedValue += part;
    }
    expect(parts).toEqual([1, 1, 1, 1, 1, 0, 0]);
    expect(returnedValue).toBe(5);
    expect(parts.every((part) => part >= 0)).toBe(true);
  });

  it('empate exato numa parte proporcional fica no par (NBR 5891) e a última parte leva o resto', () => {
    // Saída de 2,000 por 5 centavos; devolve 1,000: 5 × 1000 / 2000 = 2,5 → empate → 2 (par); a última leva 5 − 2 = 3.
    expect(proportionalValue(5, 2000, 1000, 0, 0)).toBe(2);
    expect(proportionalValue(5, 2000, 1000, 1000, 2)).toBe(3);
    // Saída de 2,000 por 7 centavos; devolve 1,000: 7 × 1000 / 2000 = 3,5 → empate → 4 (par); a última leva 7 − 4 = 3.
    expect(proportionalValue(7, 2000, 1000, 0, 0)).toBe(4);
    expect(proportionalValue(7, 2000, 1000, 1000, 4)).toBe(3);
  });

  it('devolução de tudo de uma vez é o valor original', () => {
    expect(proportionalValue(5500, 5000, 5000, 0, 0)).toBe(5500);
    expect(proportionalValue(0, 5000, 2000, 0, 0)).toBe(0);
  });

  it('devolver mais do que saiu → INVENTORY_RETURN_EXCEEDS_ORIGINAL', () => {
    expect(codeOf(() => proportionalValue(1000, 3000, 2001, 1000, 333))).toBe('INVENTORY_RETURN_EXCEEDS_ORIGINAL');
    expect(codeOf(() => proportionalValue(1000, 3000, 1, 3000, 1000))).toBe('INVENTORY_RETURN_EXCEEDS_ORIGINAL');
    expect(codeOf(() => proportionalValue(1000, 3000, 1000, 1000, 1001))).toBe('INVENTORY_RETURN_EXCEEDS_ORIGINAL');
  });

  it('recusa entrada inválida', () => {
    expect(codeOf(() => proportionalValue(1000, 0, 1, 0, 0))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => proportionalValue(1000, 3000, 0, 0, 0))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => proportionalValue(1000, 3000, 1.5, 0, 0))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => proportionalValue(-1, 3000, 1000, 0, 0))).toBe('INVENTORY_VALUE_INVALID');
    expect(codeOf(() => proportionalValue(1000, 3000, 1000, 0, -1))).toBe('INVENTORY_VALUE_INVALID');
    expect(codeOf(() => proportionalValue(1000, 3000, 1000, -1, 0))).toBe('INVENTORY_QUANTITY_INVALID');
  });
});

describe('applyValuedOutflow (devolução de compra pelo custo da entrada, limitada ao valor em estoque)', () => {
  it('o que passa do valor em estoque vira diferença de custo (nunca valor negativo)', () => {
    // Entrou 10,000 por R$ 120,00, mas o estoque já está em 10,000 por R$ 100,00 (o resto saiu por venda).
    const out = applyValuedOutflow(pos(15000, 9000), 5000, 12000);
    expect(out.valueCents).toBe(9000);
    expect(out.costDifferenceCents).toBe(3000);
    expect(out.pos).toEqual(pos(10000, 0));
  });

  it('a saída que zera o saldo leva todo o valor restante (o centavo nunca fica órfão) e registra a diferença', () => {
    const out = applyValuedOutflow(pos(5000, 6001), 5000, 6000);
    expect(out.pos).toEqual(pos(0, 0));
    expect(out.valueCents).toBe(6001);
    expect(out.costDifferenceCents).toBe(-1);
  });

  it('recusa quantidade zero ou valor inválido', () => {
    expect(codeOf(() => applyValuedOutflow(pos(5000, 6000), 0, 10))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => applyValuedOutflow(pos(5000, 6000), 1000, -1))).toBe('INVENTORY_VALUE_INVALID');
    expect(codeOf(() => applyValuedOutflow(pos(5000, 6000), 1000, 0.5))).toBe('INVENTORY_VALUE_INVALID');
  });
});

describe('averageUnitCostDisplay (custo unitário com 4 casas, só exibição)', () => {
  it('(2) 20,000 por R$ 220,00 → "11.0000"', () => {
    expect(averageUnitCostDisplay(pos(20000, 22000))).toBe('11.0000');
  });

  it('caso 9 da ADR-0007: a devolução de compra pelo custo da entrada leva o médio de 11.0000 para 10.6667', () => {
    expect(averageUnitCostDisplay(pos(15000, 16000))).toBe('10.6667');
  });

  it('arredonda pela NBR 5891 na 4ª casa e mostra zero sem saldo', () => {
    expect(averageUnitCostDisplay(pos(2000, 667))).toBe('3.3350');
    expect(averageUnitCostDisplay(pos(4, 1))).toBe('2.5000');
    expect(averageUnitCostDisplay(pos(3000, 1000))).toBe('3.3333');
    expect(averageUnitCostDisplay(pos(3000, 0))).toBe('0.0000');
    expect(averageUnitCostDisplay(EMPTY_STOCK_POSITION)).toBe('0.0000');
  });

  it('valor e quantidade no limite (produto intermediário acima de 2^53) sem perda', () => {
    expect(averageUnitCostDisplay(pos(MAX_QTY_MILLI, Number.MAX_SAFE_INTEGER))).toBe('90.0720');
  });
});

describe('valores grandes sem perda', () => {
  it('saída de 1/3 do maior saldo possível é exata (valor × qtd passa de 2^53)', () => {
    const start = pos(MAX_QTY_MILLI, Number.MAX_SAFE_INTEGER);
    const out = applyOutflow(start, 333_333_333_333_333);
    // 9.007.199.254.740.991 / 3 = 3.002.399.751.580.330,33… → 3.002.399.751.580.330
    expect(out.valueCents).toBe(3_002_399_751_580_330);
    expect(out.pos).toEqual(pos(666_666_666_666_666, 6_004_799_503_160_661));
    expect(out.valueCents + out.pos.valueCents).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('entrada que passaria do inteiro seguro (valor) ou do numeric(15,3) (quantidade) é recusada, nunca arredondada', () => {
    expect(codeOf(() => applyEntry(pos(1000, Number.MAX_SAFE_INTEGER), 1000, 1))).toBe('INVENTORY_VALUE_INVALID');
    expect(codeOf(() => applyEntry(pos(MAX_QTY_MILLI, 10), 1, 1))).toBe('INVENTORY_QUANTITY_INVALID');
  });
});

describe('entradas inválidas recusadas com erro de domínio', () => {
  it('posição inválida → INVENTORY_POSITION_INVALID', () => {
    for (const bad of [pos(-1, 0), pos(1000, -1), pos(0, 1), pos(1.5, 10), pos(10, 1.5), pos(Number.NaN, 0)]) {
      expect(codeOf(() => applyEntry(bad, 1000, 100))).toBe('INVENTORY_POSITION_INVALID');
      expect(codeOf(() => outflowValue(bad, 1))).toBe('INVENTORY_POSITION_INVALID');
      expect(codeOf(() => averageUnitCostDisplay(bad))).toBe('INVENTORY_POSITION_INVALID');
    }
    expect(codeOf(() => applyEntry(null as unknown as StockPosition, 1, 1))).toBe('INVENTORY_POSITION_INVALID');
  });

  it('posição com quantidade acima do numeric(15,3) → INVENTORY_POSITION_INVALID (teto de quantidade)', () => {
    const above = pos(MAX_QTY_MILLI + 1, 10);
    expect(codeOf(() => outflowValue(above, 1))).toBe('INVENTORY_POSITION_INVALID');
    expect(codeOf(() => applyOutflow(above, 1))).toBe('INVENTORY_POSITION_INVALID');
    expect(codeOf(() => applyValuedOutflow(above, 1, 1))).toBe('INVENTORY_POSITION_INVALID');
    expect(codeOf(() => averageUnitCostDisplay(above))).toBe('INVENTORY_POSITION_INVALID');
    expect(codeOf(() => applyEntry(above, 0, 1))).toBe('INVENTORY_POSITION_INVALID');
    expect(outflowValue(pos(MAX_QTY_MILLI, 10), MAX_QTY_MILLI)).toBe(10);
  });

  it('entrada com valor negativo, fracionado ou quantidade inválida é recusada', () => {
    expect(codeOf(() => applyEntry(EMPTY_STOCK_POSITION, 1000, -1))).toBe('INVENTORY_VALUE_INVALID');
    expect(codeOf(() => applyEntry(EMPTY_STOCK_POSITION, 1000, 0.1))).toBe('INVENTORY_VALUE_INVALID');
    expect(codeOf(() => applyEntry(EMPTY_STOCK_POSITION, -1, 10))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => applyEntry(EMPTY_STOCK_POSITION, 0.5, 10))).toBe('INVENTORY_QUANTITY_INVALID');
  });

  it('entrada sem quantidade só vale como complemento de custo de um estoque que existe', () => {
    expect(applyEntry(pos(1000, 100), 0, 50)).toEqual(pos(1000, 150));
    expect(codeOf(() => applyEntry(EMPTY_STOCK_POSITION, 0, 50))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => applyEntry(pos(1000, 100), 0, 0))).toBe('INVENTORY_QUANTITY_INVALID');
  });

  it('saída de quantidade zero ou inválida é recusada', () => {
    expect(codeOf(() => outflowValue(pos(1000, 100), 0))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => applyOutflow(pos(1000, 100), -1))).toBe('INVENTORY_QUANTITY_INVALID');
  });

  it('mensagens em português (nenhuma palavra da lista em inglês)', () => {
    const runs: Array<() => unknown> = [
      () => applyEntry(pos(-1, 0), 1, 1),
      () => applyEntry(EMPTY_STOCK_POSITION, 1000, -1),
      () => applyEntry(EMPTY_STOCK_POSITION, -1, 1),
      () => applyOutflow(pos(1000, 1), 2000),
      () => proportionalValue(1000, 3000, 4000, 0, 0),
      () => applyEntry(pos(1000, Number.MAX_SAFE_INTEGER), 1, 1),
    ];
    for (const run of runs) {
      try {
        run();
        expect.unreachable();
      } catch (error) {
        const message = (error as InventoryMathError).message;
        expect(message.length).toBeGreaterThan(10);
        expect(message).not.toMatch(/\b(the|is|was|not|already|required|invalid)\b/iu);
      }
    }
  });
});

/*
 * F5-B5 (ADR-0007 §2.6 (2) e §5): sobra de inventário entra pela quantidade × custo médio da ÚLTIMA posição não zerada, numa
 * fórmula só — `divideRoundHalfEven(valorRef × qtdSobra, qtdRef)` (NBR 5891), sem limite ao saldo; nunca houve posição → valor
 * 0 e custo desconhecido. Exemplos fechados à mão na própria ADR.
 */
describe('surplusValue (F5-B5, ADR-0007 §2.6 (2))', () => {
  it.each([
    ['posição 20,000 / 22000 e sobra 30,000 (maior que o saldo)', pos(20_000, 22_000), 30_000, 33_000],
    ['posição 3,000 / 1000 e sobra 1,000 → 333,33… → 333', pos(3_000, 1_000), 1_000, 333],
    ['saldo zero com última posição 2,000 / 667 e sobra 1,000 → 333,5 → 334 (empate vai para o par)', pos(2_000, 667), 1_000, 334],
    ['posição 20,000 / 22000 e sobra 2,000 (espelho do caso 12)', pos(20_000, 22_000), 2_000, 2_200],
    ['posição 0,005 / 1 e sobra 0,001 → 0,2 → 0', pos(5, 1), 1, 0],
  ])('%s', (_label, reference, qty, expected) => {
    expect(surplusValue(reference, qty)).toEqual({ valueCents: expected, costUnknown: false });
  });

  it('sem nenhuma posição não zerada (null): valor 0 e custo desconhecido', () => {
    expect(surplusValue(null, 5_000)).toEqual({ valueCents: 0, costUnknown: true });
  });

  it('quantidade inválida (zero, negativa, fracionária) → INVENTORY_QUANTITY_INVALID; referência zerada ou fora do formato → INVENTORY_POSITION_INVALID', () => {
    expect(codeOf(() => surplusValue(pos(1_000, 100), 0))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => surplusValue(pos(1_000, 100), -1))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => surplusValue(pos(1_000, 100), 1.5))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => surplusValue(null, 0))).toBe('INVENTORY_QUANTITY_INVALID');
    expect(codeOf(() => surplusValue(pos(0, 0), 1_000))).toBe('INVENTORY_POSITION_INVALID');
    expect(codeOf(() => surplusValue(pos(1_000, -5), 1_000))).toBe('INVENTORY_POSITION_INVALID');
  });

  it('valor acima do limite seguro de centavos → INVENTORY_VALUE_INVALID (nunca perde precisão calado)', () => {
    expect(codeOf(() => surplusValue(pos(1, Number.MAX_SAFE_INTEGER), 2))).toBe('INVENTORY_VALUE_INVALID');
  });
});
