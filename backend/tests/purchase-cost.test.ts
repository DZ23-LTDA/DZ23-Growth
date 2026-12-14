import { describe, expect, it } from 'vitest';

import { MAX_MONEY_CENTS } from '../shared/src/money.js';
import {
  allocatePurchaseCosts,
  type PurchaseHeaderCosts,
  type PurchaseLineInput,
  PurchaseCostError,
} from '../shared/src/purchase-cost.js';

/*
 * F5-A5 (decisão 6 do plano da F5; ADR-0007): custo de aquisição por item =
 *   vProd − vDesc + vFrete + vSeg + vOutro + vIPI + vICMSST
 * (créditos de ICMS/PIS/COFINS NÃO abatidos na F5 — PEND-78). Despesa do cabeçalho (o que NÃO veio por item) rateada
 * só por `allocateProportionally` (maior resto; empate → menor índice): desconto do cabeçalho pelo valor do produto;
 * frete, seguro e outras sobre o líquido (produto − desconto) das linhas que não trazem o valor próprio (null).
 */

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PurchaseCostError);
    return (error as PurchaseCostError).code;
  }
  return 'NO_ERROR';
}

/** O erro que `run` lança (o chamador já conferiu com `expect(run).toThrow(...)`). */
function errorOf(run: () => unknown): PurchaseCostError {
  try {
    run();
  } catch (error) {
    return error as PurchaseCostError;
  }
  throw new Error('esperava erro');
}

/**
 * FIX-F5-O0 item 7: gerador com semente fixa das notas variadas. `next(max)` devolve um inteiro em [0, max]. O LCG
 * antigo em `Number` (`state * 1103515245` passa de 2^53 e perde os bits baixos) degenerava: `next(3)` só dava 0 e 1
 * (RED-item4-e-item7-purchase-cost.txt). Agora é o mulberry32, que só usa 32 bits (`Math.imul`).
 */
function noteGenerator(seed: number): (max: number) => number {
  return mulberry32(seed);
}

/** mulberry32 (32 bits por `Math.imul`, sem passar de 2^53): `next(max)` → inteiro em [0, max]. */
function mulberry32(seed: number): (max: number) => number {
  let state = seed >>> 0;
  return (max: number): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const unit = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return Math.floor(unit * (max + 1));
  };
}

const NO_HEADER: PurchaseHeaderCosts = { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 };

function line(lineId: string, productCents: number, extra: Partial<PurchaseLineInput> = {}): PurchaseLineInput {
  return {
    lineId,
    productCents,
    discountCents: 0,
    freightCents: null,
    insuranceCents: null,
    otherCents: null,
    ipiCents: 0,
    icmsStCents: 0,
    ...extra,
  };
}

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

describe('allocatePurchaseCosts — cenário do plano', () => {
  it('3 itens, frete R$ 10,00 e desconto R$ 6,00 no cabeçalho, IPI por item → [10567, 21133, 31700] (soma 63400)', () => {
    /*
     * Passo a passo (valores em centavos):
     * 1. produto: 10000 / 20000 / 30000 (soma 60000).
     * 2. desconto do cabeçalho 600 rateado pelo produto (1:2:3) → 100 / 200 / 300 (exato).
     *    líquido = produto − desconto → 9900 / 19800 / 29700 (soma 59400).
     * 3. frete do cabeçalho 1000 rateado sobre o líquido pela allocateProportionally:
     *    1000 × 9900/59400 = 166,67 → piso 166 (resto 0,67)
     *    1000 × 19800/59400 = 333,33 → piso 333 (resto 0,33)
     *    1000 × 29700/59400 = 500,00 → piso 500 (resto 0)
     *    soma dos pisos 999; o centavo que sobra vai para o maior resto (índice 0) → 167 / 333 / 500.
     * 4. + IPI do XML por item 500 / 1000 / 1500; ST 0.
     *    custo = 9900 + 167 + 500 = 10567; 19800 + 333 + 1000 = 21133; 29700 + 500 + 1500 = 31700.
     * Soma 63400 = 60000 − 600 + 1000 + 3000.
     */
    const result = allocatePurchaseCosts(
      [
        line('item-1', 10000, { ipiCents: 500 }),
        line('item-2', 20000, { ipiCents: 1000 }),
        line('item-3', 30000, { ipiCents: 1500 }),
      ],
      { freightCents: 1000, insuranceCents: 0, otherCents: 0, discountCents: 600 },
    );
    expect(result).toEqual([
      { lineId: 'item-1', costCents: 10567 },
      { lineId: 'item-2', costCents: 21133 },
      { lineId: 'item-3', costCents: 31700 },
    ]);
    expect(sum(result.map((item) => item.costCents))).toBe(63400);
    expect(63400).toBe(60000 - 600 + 1000 + 3000);
  });
});

describe('allocatePurchaseCosts — valores por item e por cabeçalho', () => {
  it('soma produto − desconto + frete + seguro + outras + IPI + ST da própria linha', () => {
    const result = allocatePurchaseCosts(
      [line('a', 10000, { discountCents: 500, freightCents: 300, insuranceCents: 200, otherCents: 100, ipiCents: 1000, icmsStCents: 700 })],
      NO_HEADER,
    );
    expect(result).toEqual([{ lineId: 'a', costCents: 10000 - 500 + 300 + 200 + 100 + 1000 + 700 }]);
  });

  it('a despesa do cabeçalho vai só para as linhas sem valor próprio (null); a linha com valor próprio não recebe de novo', () => {
    const result = allocatePurchaseCosts(
      [
        line('a', 10000, { freightCents: 300 }),
        line('b', 10000),
        line('c', 30000),
      ],
      { freightCents: 1000, insuranceCents: 0, otherCents: 0, discountCents: 0 },
    );
    // 1000 entre b e c (1:3) → 250 / 750; a fica só com o próprio 300.
    expect(result.map((item) => item.costCents)).toEqual([10300, 10250, 30750]);
    expect(sum(result.map((item) => item.costCents))).toBe(50000 + 300 + 1000);
  });

  it('valor próprio zero também é "veio por item" (diferente de null)', () => {
    const result = allocatePurchaseCosts(
      [line('a', 10000, { insuranceCents: 0 }), line('b', 10000)],
      { freightCents: 0, insuranceCents: 99, otherCents: 0, discountCents: 0 },
    );
    expect(result.map((item) => item.costCents)).toEqual([10000, 10099]);
  });

  it('seguro e outras despesas do cabeçalho rateados como o frete', () => {
    const result = allocatePurchaseCosts(
      [line('a', 10000), line('b', 20000), line('c', 30000)],
      { freightCents: 0, insuranceCents: 60, otherCents: 7, discountCents: 0 },
    );
    // seguro 60 → 10/20/30; outras 7 → pisos 1/2/3 (restos 1/2/3 sextos... 7×1/6=1,17; 7×2/6=2,33; 7×3/6=3,5)
    // soma dos pisos 6, sobra 1 → maior resto é o índice 2 (0,5) → 1/2/4.
    expect(result.map((item) => item.costCents)).toEqual([10011, 20022, 30034]);
  });
});

describe('allocatePurchaseCosts — resto distribuído de forma determinística e soma exata', () => {
  it('empate de restos: o centavo vai para o menor índice, sempre igual', () => {
    const lines = [line('a', 100), line('b', 100), line('c', 100)];
    const header = { freightCents: 2, insuranceCents: 0, otherCents: 0, discountCents: 0 };
    const first = allocatePurchaseCosts(lines, header);
    expect(first.map((item) => item.costCents)).toEqual([101, 101, 100]);
    for (let run = 0; run < 5; run += 1) expect(allocatePurchaseCosts(lines, header)).toEqual(first);
  });

  it('desconto do cabeçalho que não divide exato: soma do desconto rateado = desconto, ao centavo', () => {
    const result = allocatePurchaseCosts(
      [line('a', 333), line('b', 333), line('c', 334)],
      { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 100 },
    );
    expect(sum(result.map((item) => item.costCents))).toBe(1000 - 100);
    expect(result.map((item) => item.costCents)).toEqual([300, 300, 300]);
  });

  it('o gerador das notas varia de verdade (não degenera em sequência constante)', () => {
    const next = noteGenerator(7);
    const small = Array.from({ length: 200 }, () => next(3));
    expect(new Set(small)).toEqual(new Set([0, 1, 2, 3]));
    for (const value of [0, 1, 2, 3]) expect(small.filter((item) => item === value).length).toBeGreaterThan(20);
    const large = Array.from({ length: 200 }, () => next(500_000));
    expect(new Set(large).size).toBeGreaterThan(190);
    expect(large.every((item) => Number.isSafeInteger(item) && item >= 0 && item <= 500_000)).toBe(true);
  });

  it('200 notas variadas (semente fixa): soma dos custos = total da nota, cada custo ≥ 0', () => {
    const next = noteGenerator(7);
    let calculated = 0;
    const refused: Record<string, number> = {};
    let withHeaderExpense = 0;
    let withOwnExpense = 0;
    for (let note = 0; note < 200; note += 1) {
      const count = 1 + next(8);
      const lines: PurchaseLineInput[] = [];
      for (let index = 0; index < count; index += 1) {
        const productCents = next(500_000);
        lines.push(line(`n${note}-l${index}`, productCents, {
          discountCents: next(productCents),
          freightCents: next(3) === 0 ? next(5000) : null,
          insuranceCents: next(3) === 0 ? next(5000) : null,
          otherCents: next(3) === 0 ? next(5000) : null,
          ipiCents: next(20000),
          icmsStCents: next(20000),
        }));
      }
      const netTotal = sum(lines.map((item) => item.productCents - item.discountCents));
      const productTotal = sum(lines.map((item) => item.productCents));
      const header: PurchaseHeaderCosts = {
        discountCents: productTotal === 0 ? 0 : next(Math.min(netTotal, 3000)),
        freightCents: lines.some((item) => item.freightCents === null) ? next(9000) : 0,
        insuranceCents: lines.some((item) => item.insuranceCents === null) ? next(9000) : 0,
        otherCents: lines.some((item) => item.otherCents === null) ? next(9000) : 0,
      };
      if (header.freightCents + header.insuranceCents + header.otherCents > 0) withHeaderExpense += 1;
      if (lines.some((item) => item.freightCents !== null || item.insuranceCents !== null || item.otherCents !== null)) withOwnExpense += 1;
      let result: Array<{ lineId: string; costCents: number }>;
      try {
        result = allocatePurchaseCosts(lines, header);
      } catch (error) {
        // Só é aceitável a recusa prevista: despesa do cabeçalho sem linha que a receba (líquido zero em todas as que
        // não trazem o valor próprio). Desconto do cabeçalho até o líquido nunca é recusado (FIX-F5-O0 item 4).
        expect(error).toBeInstanceOf(PurchaseCostError);
        const code = (error as PurchaseCostError).code;
        expect(code, `nota ${note}`).toBe('PURCHASE_COST_HEADER_UNALLOCATED');
        refused[code] = (refused[code] ?? 0) + 1;
        continue;
      }
      calculated += 1;
      const expected = productTotal
        - sum(lines.map((item) => item.discountCents)) - header.discountCents
        + sum(lines.map((item) => item.freightCents ?? 0)) + header.freightCents
        + sum(lines.map((item) => item.insuranceCents ?? 0)) + header.insuranceCents
        + sum(lines.map((item) => item.otherCents ?? 0)) + header.otherCents
        + sum(lines.map((item) => item.ipiCents + item.icmsStCents));
      expect(sum(result.map((item) => item.costCents)), `nota ${note}`).toBe(expected);
      expect(result.every((item) => item.costCents >= 0), `nota ${note}`).toBe(true);
      expect(result.map((item) => item.lineId)).toEqual(lines.map((item) => item.lineId));
    }
    // Contadores conferidos: quase todas as notas são calculadas (a recusa é rara e só a prevista), e o lote exercita
    // tanto despesa do cabeçalho quanto despesa própria por item.
    expect(calculated + (refused.PURCHASE_COST_HEADER_UNALLOCATED ?? 0)).toBe(200);
    expect(calculated).toBeGreaterThanOrEqual(195);
    expect(withHeaderExpense).toBeGreaterThan(100);
    expect(withOwnExpense).toBeGreaterThan(100);
  });
});

describe('allocatePurchaseCosts — valores grandes sem perda', () => {
  it('rateio no limite do numeric(14,2) (produto × peso passa de 2^53) fecha ao centavo', () => {
    const result = allocatePurchaseCosts(
      [line('a', 33_333_333_333_333), line('b', 33_333_333_333_333), line('c', 33_333_333_333_333)],
      { freightCents: MAX_MONEY_CENTS, insuranceCents: 0, otherCents: 0, discountCents: 0 },
    );
    // 99.999.999.999.999 / 3 = 33.333.333.333.333 exato.
    expect(result.map((item) => item.costCents)).toEqual([66_666_666_666_666, 66_666_666_666_666, 66_666_666_666_666]);
    expect(sum(result.map((item) => item.costCents))).toBe(99_999_999_999_999 * 2);
  });

  it('despesa do cabeçalho acima do numeric(14,2) ou custo acima do inteiro seguro → PURCHASE_COST_INVALID', () => {
    expect(codeOf(() => allocatePurchaseCosts([line('a', 100)], { ...NO_HEADER, freightCents: MAX_MONEY_CENTS + 1 }))).toBe('PURCHASE_COST_INVALID');
    expect(codeOf(() => allocatePurchaseCosts(
      [line('a', 100, { ipiCents: Number.MAX_SAFE_INTEGER })],
      NO_HEADER,
    ))).toBe('PURCHASE_COST_INVALID');
  });
});

describe('allocatePurchaseCosts — entradas inválidas recusadas com erro de domínio', () => {
  it('nota sem itens, item repetido ou sem identificador → PURCHASE_COST_INVALID', () => {
    expect(codeOf(() => allocatePurchaseCosts([], NO_HEADER))).toBe('PURCHASE_COST_INVALID');
    expect(codeOf(() => allocatePurchaseCosts([line('a', 1), line('a', 2)], NO_HEADER))).toBe('PURCHASE_COST_INVALID');
    expect(codeOf(() => allocatePurchaseCosts([line('', 1)], NO_HEADER))).toBe('PURCHASE_COST_INVALID');
  });

  it('valor negativo, fracionado, não numérico ou null onde não pode → PURCHASE_COST_INVALID', () => {
    const bads: Array<Partial<PurchaseLineInput>> = [
      { productCents: -1 },
      { productCents: 10.5 },
      { discountCents: -1 },
      { freightCents: -1 },
      { insuranceCents: 0.5 },
      { otherCents: Number.NaN },
      { ipiCents: -1 },
      { icmsStCents: null as unknown as number },
      { discountCents: null as unknown as number },
    ];
    for (const bad of bads) {
      expect(codeOf(() => allocatePurchaseCosts([line('a', 1000, bad)], NO_HEADER))).toBe('PURCHASE_COST_INVALID');
    }
    for (const header of [{ ...NO_HEADER, freightCents: -1 }, { ...NO_HEADER, discountCents: 1.5 }, { ...NO_HEADER, otherCents: null as unknown as number }]) {
      expect(codeOf(() => allocatePurchaseCosts([line('a', 1000)], header))).toBe('PURCHASE_COST_INVALID');
    }
  });

  it('desconto maior que o produto (na linha ou o do cabeçalho maior que o líquido da nota) → PURCHASE_COST_DISCOUNT_EXCEEDS_PRODUCT (custo nunca negativo)', () => {
    expect(codeOf(() => allocatePurchaseCosts([line('a', 100, { discountCents: 150 })], NO_HEADER))).toBe('PURCHASE_COST_DISCOUNT_EXCEEDS_PRODUCT');
    // FIX-F5-O0 item 4: líquido da nota = (100 − 90) + 100 = 110; desconto do cabeçalho 111 não cabe.
    // (O caso antigo, desconto do cabeçalho 50 com líquido 110, é nota VÁLIDA: rateado pelo líquido dá custos [5, 55].)
    expect(codeOf(() => allocatePurchaseCosts(
      [line('a', 100, { discountCents: 90 }), line('b', 100)],
      { ...NO_HEADER, discountCents: 111 },
    ))).toBe('PURCHASE_COST_DISCOUNT_EXCEEDS_PRODUCT');
    expect(allocatePurchaseCosts(
      [line('a', 100, { discountCents: 90 }), line('b', 100)],
      { ...NO_HEADER, discountCents: 110 },
    ).map((item) => item.costCents)).toEqual([0, 0]);
  });

  it('despesa do cabeçalho sem linha que possa recebê-la → PURCHASE_COST_HEADER_UNALLOCATED (nenhum centavo some)', () => {
    expect(codeOf(() => allocatePurchaseCosts([line('a', 100, { freightCents: 10 })], { ...NO_HEADER, freightCents: 5 }))).toBe('PURCHASE_COST_HEADER_UNALLOCATED');
    expect(codeOf(() => allocatePurchaseCosts([line('a', 100, { discountCents: 100 })], { ...NO_HEADER, otherCents: 5 }))).toBe('PURCHASE_COST_HEADER_UNALLOCATED');
    // FIX-F5-O1: desconto do cabeçalho com TODAS as linhas de líquido zero não é "despesa sem linha": é desconto maior que
    // a soma dos líquidos (zero) → DISCOUNT_EXCEEDS_PRODUCT no campo do cabeçalho (antes caía em HEADER_UNALLOCATED).
    expect(codeOf(() => allocatePurchaseCosts([line('a', 0)], { ...NO_HEADER, discountCents: 1 }))).toBe('PURCHASE_COST_DISCOUNT_EXCEEDS_PRODUCT');
  });

  it('FIX-F5-O1: todas as linhas com líquido zero e desconto do cabeçalho > 0 → DISCOUNT_EXCEEDS_PRODUCT no cabeçalho, com o valor', () => {
    const run = () => allocatePurchaseCosts(
      [line('a', 5000, { discountCents: 5000 }), line('b', 0), line('c', 300, { discountCents: 300 })],
      { ...NO_HEADER, discountCents: 250 },
    );
    expect(run).toThrow(PurchaseCostError);
    const error = errorOf(run);
    expect(error.code).toBe('PURCHASE_COST_DISCOUNT_EXCEEDS_PRODUCT');
    expect(error.field).toBe('header.discountCents');
    expect(error.message).toMatch(/desconto do cabeçalho/iu);
    expect(error.message).toContain('2,50');
    expect(error.message).toContain('0,00');
  });

  it('mensagens em português (nenhuma palavra da lista em inglês)', () => {
    const runs: Array<() => unknown> = [
      () => allocatePurchaseCosts([], NO_HEADER),
      () => allocatePurchaseCosts([line('a', -1)], NO_HEADER),
      () => allocatePurchaseCosts([line('a', 100, { discountCents: 150 })], NO_HEADER),
      () => allocatePurchaseCosts([line('a', 100, { freightCents: 10 })], { ...NO_HEADER, freightCents: 5 }),
    ];
    for (const run of runs) {
      expect(run).toThrow(PurchaseCostError);
      const message = errorOf(run).message;
      expect(message.length).toBeGreaterThan(10);
      expect(message).not.toMatch(/\b(the|is|was|not|already|required|invalid)\b/iu);
    }
  });

  it('nenhuma mensagem cita nome técnico em inglês (camelCase, "Cents", "header", "lines") e cada erro culpa o campo certo', () => {
    const cases: Array<{ run: () => unknown; field: string }> = [
      { run: () => allocatePurchaseCosts([], NO_HEADER), field: 'lines' },
      { run: () => allocatePurchaseCosts([line('a', 1), line('a', 2)], NO_HEADER), field: 'lineId' },
      { run: () => allocatePurchaseCosts([line('a', -1)], NO_HEADER), field: 'productCents' },
      { run: () => allocatePurchaseCosts([line('a', 100, { ipiCents: 0.5 })], NO_HEADER), field: 'ipiCents' },
      { run: () => allocatePurchaseCosts([line('a', 100, { freightCents: -1 })], NO_HEADER), field: 'freightCents' },
      { run: () => allocatePurchaseCosts([line('a', 100, { discountCents: 150 })], NO_HEADER), field: 'discountCents' },
      { run: () => allocatePurchaseCosts([line('a', 100)], { ...NO_HEADER, freightCents: -1 }), field: 'header.freightCents' },
      { run: () => allocatePurchaseCosts([line('a', 100)], { ...NO_HEADER, insuranceCents: MAX_MONEY_CENTS + 1 }), field: 'header.insuranceCents' },
      { run: () => allocatePurchaseCosts([line('a', 100)], { ...NO_HEADER, discountCents: 101 }), field: 'header.discountCents' },
      { run: () => allocatePurchaseCosts([line('a', 100, { otherCents: 3 })], { ...NO_HEADER, otherCents: 5 }), field: 'header.otherCents' },
      { run: () => allocatePurchaseCosts([line('a', 0)], { ...NO_HEADER, discountCents: 1 }), field: 'header.discountCents' },
      { run: () => allocatePurchaseCosts([line('a', 100, { ipiCents: Number.MAX_SAFE_INTEGER })], NO_HEADER), field: 'costCents' },
    ];
    for (const { run, field } of cases) {
      expect(run).toThrow(PurchaseCostError);
      const error = errorOf(run);
      expect(error.field, error.message).toBe(field);
      expect(error.message, error.message).not.toMatch(/[a-z][A-Z]|Cents|\bheader\b|\blines?\b|\blineId\b/u);
    }
  });
});

describe('allocatePurchaseCosts — desconto do cabeçalho rateado pelo LÍQUIDO (FIX-F5-O0 item 4)', () => {
  it('linhas {produto 10000, desconto 9000} e {10000, 0}, desconto do cabeçalho 4000 → custos [636, 6364] (soma 7000)', () => {
    /*
     * Líquido de cada linha (produto − desconto da linha): 1000 e 10000 (soma 11000).
     * Desconto do cabeçalho 4000 rateado pelo líquido (allocateProportionally):
     *   4000 × 1000/11000  =  363,63… → piso 363 (resto 0,636…)
     *   4000 × 10000/11000 = 3636,36… → piso 3636 (resto 0,363…)
     *   soma dos pisos 3999; o centavo que sobra vai para o maior resto (índice 0) → 364 / 3636.
     * Custo = 1000 − 364 = 636; 10000 − 3636 = 6364. Soma 7000 = 20000 − 9000 − 4000.
     * (Rateado pelo BRUTO seria 2000/2000 e a primeira linha ficaria com 1000 − 2000 < 0: nota válida recusada.)
     */
    const result = allocatePurchaseCosts(
      [line('a', 10000, { discountCents: 9000 }), line('b', 10000)],
      { ...NO_HEADER, discountCents: 4000 },
    );
    expect(result).toEqual([{ lineId: 'a', costCents: 636 }, { lineId: 'b', costCents: 6364 }]);
    expect(sum(result.map((item) => item.costCents))).toBe(7000);
  });

  it('desconto do cabeçalho maior que a soma dos líquidos → erro no campo do CABEÇALHO, nunca no item', () => {
    const run = () => allocatePurchaseCosts(
      [line('a', 10000, { discountCents: 9000 }), line('b', 10000)],
      { ...NO_HEADER, discountCents: 11001 },
    );
    expect(run).toThrow(PurchaseCostError);
    const error = errorOf(run);
    expect(error.code).toBe('PURCHASE_COST_DISCOUNT_EXCEEDS_PRODUCT');
    expect(error.field).toBe('header.discountCents');
    expect(error.message).toMatch(/desconto do cabeçalho/iu);
    expect(error.message).toContain('110,00');
    expect(error.message).not.toMatch(/item a\b/u);
    // No limite exato (= soma dos líquidos) a nota fecha com custo zero, nunca negativo.
    expect(allocatePurchaseCosts(
      [line('a', 10000, { discountCents: 9000 }), line('b', 10000)],
      { ...NO_HEADER, discountCents: 11000 },
    ).map((item) => item.costCents)).toEqual([0, 0]);
  });

  it('propriedade em 300 notas com desconto do cabeçalho até o líquido: soma exata e nenhum custo negativo', () => {
    const next = mulberry32(20261213);
    let checked = 0;
    for (let note = 0; note < 300; note += 1) {
      const count = 1 + next(6);
      const lines: PurchaseLineInput[] = [];
      for (let index = 0; index < count; index += 1) {
        const productCents = 1 + next(200_000);
        // Descontos de linha altos de propósito (até 100%), onde o rateio pelo bruto quebrava.
        lines.push(line(`p${note}-${index}`, productCents, { discountCents: next(productCents) }));
      }
      const netTotal = sum(lines.map((item) => item.productCents - item.discountCents));
      if (netTotal === 0) continue;
      const headerDiscount = next(netTotal);
      const result = allocatePurchaseCosts(lines, { ...NO_HEADER, discountCents: headerDiscount });
      expect(sum(result.map((item) => item.costCents)), `nota ${note}`).toBe(netTotal - headerDiscount);
      expect(result.every((item) => item.costCents >= 0), `nota ${note}`).toBe(true);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(290);
  });
});
