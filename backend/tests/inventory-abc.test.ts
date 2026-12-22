import { describe, expect, it } from 'vitest';

import { ABC_DEFAULT_CUTS, classifyAbc } from '../api/src/inventory/analytics/index.js';

/*
 * F5-B7 (REQ-F5-027): curva ABC pura. Peso = valor (ou quantidade) consumido no período; ordem = peso decrescente e, no
 * empate, productId crescente (determinístico); cortes padrão A até 80% (800.000 ppm) e B até 95% (950.000 ppm) do acumulado,
 * com o produto que CRUZA o corte ficando na classe de cima (o maior nunca fica fora da A). Produto sem consumo = C.
 * Percentuais em ppm inteiros (NBR 5891); nenhuma conta em ponto flutuante. Dados SINTETICOS.
 */
const P = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('F5-B7: classifyAbc', () => {
  it('ABC com 5 produtos: cortes 80/95 e empate decidido pelo id', () => {
    // 50 + 30 + 10 + 6 + 4 = 100. Acumulado antes de cada: 0, 50, 80, 90, 96.
    const rows = classifyAbc([
      { productId: P(5), weight: 4_00 }, { productId: P(3), weight: 10_00 }, { productId: P(1), weight: 50_00 },
      { productId: P(4), weight: 6_00 }, { productId: P(2), weight: 30_00 },
    ]);
    expect(rows.map((row) => [row.productId, row.rank, row.cls, row.sharePpm, row.cumulativePpm])).toEqual([
      [P(1), 1, 'A', 500_000, 500_000],
      [P(2), 2, 'A', 300_000, 800_000],
      [P(3), 3, 'B', 100_000, 900_000],
      [P(4), 4, 'B', 60_000, 960_000],
      [P(5), 5, 'C', 40_000, 1_000_000],
    ]);
    expect(ABC_DEFAULT_CUTS).toEqual({ aPpm: 800_000, bPpm: 950_000 });
  });

  it('empate de peso: productId crescente decide a ordem, também atravessando o corte; a entrada fora de ordem não muda nada', () => {
    const input = [{ productId: P(9), weight: 25 }, { productId: P(7), weight: 25 }, { productId: P(8), weight: 25 }, { productId: P(6), weight: 25 }];
    const first = classifyAbc(input);
    const second = classifyAbc([...input].reverse());
    expect(first).toEqual(second);
    expect(first.map((row) => [row.productId, row.cls, row.cumulativePpm])).toEqual([
      [P(6), 'A', 250_000], [P(7), 'A', 500_000], [P(8), 'A', 750_000], [P(9), 'A', 1_000_000],
    ]);
    // Com cortes 50/75: antes de P(8) o acumulado é 50% (não é < 50%) → B; antes de P(9), 75% → C.
    expect(classifyAbc(input, { aPpm: 500_000, bPpm: 750_000 }).map((row) => row.cls)).toEqual(['A', 'A', 'B', 'C']);
  });

  it('produtos sem movimento ficam na C, com participação zero, depois dos que tiveram consumo', () => {
    const rows = classifyAbc([{ productId: P(3), weight: 0 }, { productId: P(1), weight: 0 }, { productId: P(2), weight: 1_000 }]);
    expect(rows.map((row) => [row.productId, row.cls, row.sharePpm, row.cumulativePpm, row.weight])).toEqual([
      [P(2), 'A', 1_000_000, 1_000_000, 1_000], [P(1), 'C', 0, 1_000_000, 0], [P(3), 'C', 0, 1_000_000, 0],
    ]);
  });

  it('nenhum consumo no período: todos C com zero; lista vazia devolve vazia', () => {
    expect(classifyAbc([{ productId: P(2), weight: 0 }, { productId: P(1), weight: 0 }]).map((row) => [row.productId, row.cls, row.sharePpm, row.cumulativePpm]))
      .toEqual([[P(1), 'C', 0, 0], [P(2), 'C', 0, 0]]);
    expect(classifyAbc([])).toEqual([]);
  });

  it('o maior produto nunca fica fora da A, mesmo sozinho acima do corte', () => {
    const rows = classifyAbc([{ productId: P(1), weight: 90 }, { productId: P(2), weight: 6 }, { productId: P(3), weight: 4 }]);
    expect(rows.map((row) => row.cls)).toEqual(['A', 'B', 'C']);
  });

  it('participação pela NBR 5891 (meio-par) e acumulado da soma exata (o último fecha em 1.000.000)', () => {
    // 1/3 = 333.333,33… → 333.333; 2/3 = 666.666,66… → 666.667; o acumulado vem da soma dos pesos, não das participações.
    const rows = classifyAbc([{ productId: P(1), weight: 1 }, { productId: P(2), weight: 1 }, { productId: P(3), weight: 1 }]);
    expect(rows.map((row) => [row.sharePpm, row.cumulativePpm])).toEqual([[333_333, 333_333], [333_333, 666_667], [333_333, 1_000_000]]);
    // Empate exato: 1/8 = 125.000 (exato); 1/16 de 1.000.000 = 62.500 (exato); 1 em 2.000.000 ppm = 0,5 → 0 (par).
    expect(classifyAbc([{ productId: P(1), weight: 1 }, { productId: P(2), weight: 1_999_999 }]).find((row) => row.productId === P(1))!.sharePpm).toBe(0);
    expect(classifyAbc([{ productId: P(1), weight: 3 }, { productId: P(2), weight: 1_999_997 }]).find((row) => row.productId === P(1))!.sharePpm).toBe(2);
  });

  it('valores grandes (centavos perto do inteiro seguro) sem perda: conta em BigInt', () => {
    const big = 9_007_199_254_740_991;
    const rows = classifyAbc([{ productId: P(1), weight: big }, { productId: P(2), weight: 1 }]);
    expect(rows.map((row) => [row.cls, row.sharePpm, row.cumulativePpm])).toEqual([['A', 1_000_000, 1_000_000], ['C', 0, 1_000_000]]);
  });

  it('entrada inválida → INVENTORY_ANALYTICS_INVALID com mensagem em português (peso negativo, fracionado, id repetido, cortes fora de ordem)', () => {
    const invalid = (work: () => unknown) => {
      try {
        work();
      } catch (error) {
        return error as { code: string; message: string };
      }
      throw new Error('não lançou');
    };
    for (const work of [
      () => classifyAbc([{ productId: P(1), weight: -1 }]),
      () => classifyAbc([{ productId: P(1), weight: 1.5 }]),
      () => classifyAbc([{ productId: P(1), weight: 1 }, { productId: P(1), weight: 2 }]),
      () => classifyAbc([{ productId: P(1), weight: 1 }], { aPpm: 950_000, bPpm: 800_000 }),
      () => classifyAbc([{ productId: P(1), weight: 1 }], { aPpm: 0, bPpm: 800_000 }),
      () => classifyAbc([{ productId: P(1), weight: 1 }], { aPpm: 800_000, bPpm: 1_000_001 }),
    ]) {
      const error = invalid(work);
      expect(error.code).toBe('INVENTORY_ANALYTICS_INVALID');
      expect(error.message).not.toMatch(/\b(the|is|was|not|already|required|invalid)\b/iu);
    }
  });
});
