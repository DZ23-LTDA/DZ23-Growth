import { describe, expect, it } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { mirroredComplementPart, mirroredReturnPart } from '../api/src/fiscal/events/returns/return-mirror.js';

import type { MirroredPart, OriginalReform } from '../api/src/fiscal/events/returns/return.types.js';

/*
 * R27-JAN: a divisão em centavos da parte da original, só a função pura. Sorteio com semente fixa: quantidades quebradas, bases pequenas e
 * grandes, alíquotas de 0,1% a 26,5% e cancelamentos repetidos no caminho. Dados SINTETICOS.
 */
const KEY = '3'.repeat(44);
const original = (baseCents: number, rates: [number, number, number]): OriginalReform => ({
  cclasstrib: '000001', baseCents, valueCents: baseCents * 2,
  lines: (['cbs', 'ibs_uf', 'ibs_mun'] as const).map((taxKind, index) => ({ taxKind, ratePpm: rates[index]!, amountCents: taxOf(baseCents, rates[index]!), informative: true })),
});
const kinds = ['cbs', 'ibs_uf', 'ibs_mun'] as const;
const taken = (part: ReturnType<typeof mirroredReturnPart>): MirroredPart => ({ baseCents: part.baseCents,
  amounts: { cbs: part.lines[0]!.amountCents, ibs_uf: part.lines[1]!.amountCents, ibs_mun: part.lines[2]!.amountCents } });

function run(rounds: number, maxCancels: number) {
  let seed = 27_012_027;
  const random = (max: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor((seed / 2_147_483_648) * max); };
  let drift = 0;
  let worst = 0;
  for (let round = 0; round < rounds; round += 1) {
    const whole = original(1 + random(round % 2 === 0 ? 500 : 5_000_000), [1_000 + random(264_000), 1_000 + random(180_000), random(20_000)]);
    const invoiced = (1 + random(12)) * (round % 3 === 0 ? 3_333 : 10_000);
    const live: Array<{ units: number; part: MirroredPart }> = [];
    let cancels = random(maxCancels + 1);
    let before = 0;
    while (before < invoiced) {
      // Metade dos sorteios com muitas partes pequenas, para o arredondamento aparecer.
      const requested = 1 + random(round % 4 < 2 ? invoiced - before : Math.min(invoiced - before, Math.ceil(invoiced / 6)));
      const part = mirroredReturnPart(KEY, whole, { invoiced, before, requested }, live, true);
      for (const line of part.lines) {
        expect(line.amountCents).toBeGreaterThanOrEqual(0);
        expect(Math.abs(line.amountCents - (part.baseCents * line.ratePpm) / 1_000_000)).toBeLessThanOrEqual(1);
      }
      live.push({ units: requested, part: taken(part) });
      before += requested;
      if (cancels > 0 && live.length > 1 && random(2) === 0) {
        cancels -= 1;
        before -= live.splice(random(live.length), 1)[0]!.units;
      }
    }
    expect(live.reduce((sum, entry) => sum + entry.part.baseCents, 0), `base da rodada ${round}`).toBe(whole.baseCents);
    for (const [index, kind] of kinds.entries()) {
      const gap = Math.abs(live.reduce((sum, entry) => sum + entry.part.amounts[kind], 0) - whole.lines[index]!.amountCents);
      if (gap > 0) drift += 1;
      worst = Math.max(worst, gap);
    }
  }
  return { drift, worst };
}

describe('R27-JAN: rateio da base e do imposto da original', () => {
  it('sem cancelamento: 5.000 sorteios somam exatamente a base e os três valores da original', () => {
    expect(run(5_000, 0)).toEqual({ drift: 0, worst: 0 });
  });

  it('com até quatro cancelamentos no caminho: a base e os três valores também fecham', () => {
    expect(run(5_000, 4)).toEqual({ drift: 0, worst: 0 });
  });

  it('devolução total de uma vez: os valores da original, mesmo quando o fornecedor arredondou 1 centavo para o outro lado', () => {
    const whole = original(10_050, [9_000, 1_000, 0]);
    whole.lines[0]!.amountCents = 91; // 90,45 arredonda para 90; o XML do fornecedor trouxe 91.
    expect(taken(mirroredReturnPart(KEY, whole, { invoiced: 30_000, before: 0, requested: 30_000 }, [], true))).toEqual({ baseCents: 10_050, amounts: { cbs: 91, ibs_uf: 10, ibs_mun: 0 } });
  });

  it('parcial de dezembro, que refez a conta, entra pela proporção: janeiro leva só o resto da base da original', () => {
    const part = mirroredReturnPart(KEY, original(391_750, [9_000, 1_000, 0]), { invoiced: 50_000, before: 10_000, requested: 40_000 }, [], true);
    expect(part.baseCents).toBe(391_750 - 78_350);
  });

  it('complementar: base na proporção da original; sem o valor da operação, não há conta', () => {
    const whole = original(391_750, [9_000, 1_000, 0]);
    expect(mirroredComplementPart(KEY, { ...whole, valueCents: 500_000 }, 10_000, true)).toMatchObject({ baseCents: 7_835 });
    expect(mirroredComplementPart(KEY, { ...whole, valueCents: null }, 10_000, true)).toBeNull();
    expect(mirroredComplementPart(KEY, { ...whole, valueCents: 0 }, 10_000, true)).toBeNull();
  });
});
