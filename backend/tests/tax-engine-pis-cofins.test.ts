import { describe, expect, it } from 'vitest';

import { pisCofinsHighlighted } from '../api/src/fiscal/tax-engine/index.js';
import {
  calculate,
  engine,
  gapsOf,
  input,
  internalIcms,
  lineOf,
  nationalRule,
  operation,
  profile,
  ruleRepository,
} from './helpers/tax-engine-fixtures.js';

/*
 * F4-C3: PIS/COFINS pelo regime do perfil. As alíquotas vêm das regras nacionais REAIS do nacionais.json (Lei 9.715/1998,
 * Lei 9.718/1998, Lei 10.637/2002 e Lei 10.833/2003), nunca escritas à mão aqui.
 */

const deps = () => engine(ruleRepository([internalIcms('SP', 180000)]));
const amountOf = (base: number, ppm: number) => Number((BigInt(base) * BigInt(ppm) + 500_000n) / 1_000_000n);

describe('F4-C3: PIS e COFINS', () => {
  it('PIS/COFINS cumulativo e não cumulativo pela regra do regime', async () => {
    const pisCum = nationalRule('nacional.pis.cumulativo.lucro-presumido');
    const cofinsCum = nationalRule('nacional.cofins.cumulativa.lucro-presumido');
    expect(pisCum).toMatchObject({ source: { status: 'oficial', act: expect.stringContaining('9.715') } }); // PEND-49 resolvida (K3)
    const presumido = await calculate(input(), deps());
    expect(lineOf(presumido, 'pis')).toMatchObject({ cst: '01', baseCents: 82000, ratePpm: pisCum.ratePpm, amountCents: amountOf(82000, pisCum.ratePpm!),
      ruleId: 'nacional.pis.cumulativo.lucro-presumido' });
    expect(lineOf(presumido, 'cofins')).toMatchObject({ ratePpm: cofinsCum.ratePpm, amountCents: amountOf(82000, cofinsCum.ratePpm!) });

    const pisNc = nationalRule('nacional.pis.nao-cumulativo.lucro-real');
    const cofinsNc = nationalRule('nacional.cofins.nao-cumulativa.lucro-real');
    const real = await calculate(input({ emitter: { profile: profile({ regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo' }) } }), deps());
    expect(lineOf(real, 'pis')).toMatchObject({ ratePpm: pisNc.ratePpm, amountCents: amountOf(82000, pisNc.ratePpm!) });
    expect(lineOf(real, 'cofins')).toMatchObject({ ratePpm: cofinsNc.ratePpm, amountCents: amountOf(82000, cofinsNc.ratePpm!) });
    // Por dentro: não somam no total.
    expect(real.totals.documentCents).toBe(100000);
  });

  it('base com frete, seguro e outras despesas, menos desconto e menos o ICMS destacado', async () => {
    const pisCum = nationalRule('nacional.pis.cumulativo.lucro-presumido').ratePpm!;
    const result = await calculate(input({ header: { freightCents: 2000, insuranceCents: 500, otherCents: 500, discountCents: 1000 } }), deps());
    expect(lineOf(result, 'pis')).toMatchObject({ baseCents: 83640, amountCents: amountOf(83640, pisCum) });
  });

  it('Simples: sem destaque de PIS/COFINS', async () => {
    expect(pisCofinsHighlighted({ pisCofinsRegime: 'simples', crt: '1' })).toBe(false);
    expect(pisCofinsHighlighted({ pisCofinsRegime: 'cumulativo', crt: '4' })).toBe(false);
    expect(pisCofinsHighlighted({ pisCofinsRegime: 'cumulativo', crt: '3' })).toBe(true);
  });

  it('lucro real no cumulativo: a regra nacional não vale; pede a regra da empresa', async () => {
    const gaps = await gapsOf(input({ emitter: { profile: profile({ regime: 'lucro_real', pisCofinsRegime: 'cumulativo' }) } }), deps());
    expect(gaps).toEqual([
      expect.objectContaining({ code: 'TAX_RULE_NOT_APPLICABLE', taxKind: 'pis' }),
      expect.objectContaining({ code: 'TAX_RULE_NOT_APPLICABLE', taxKind: 'cofins' }),
    ]);
    const company = engine(ruleRepository([internalIcms('SP', 180000),
      ['empresa.pis.SINTETICO', { taxKind: 'pis', match: { regime: 'lucro_real' }, ratePpm: 6500 }],
      ['empresa.cofins.SINTETICO', { taxKind: 'cofins', match: { regime: 'lucro_real' }, ratePpm: 30000 }]]));
    const result = await calculate(input({ emitter: { profile: profile({ regime: 'lucro_real', pisCofinsRegime: 'cumulativo' }) } }), company);
    expect(lineOf(result, 'pis')).toMatchObject({ ratePpm: 6500, ruleId: 'empresa.pis.SINTETICO' });
  });

  it('regime sem regra nacional (imune/isenta) → lacuna', async () => {
    const gaps = await gapsOf(input({ emitter: { profile: profile({ regime: 'imune_isenta', pisCofinsRegime: 'cumulativo' }) } }), deps());
    expect(gaps.map((gap) => [gap.code, gap.taxKind])).toEqual([['TAX_RULE_NOT_FOUND', 'pis'], ['TAX_RULE_NOT_FOUND', 'cofins']]);
  });

  it('fato gerador em 2027: as regras de PIS/COFINS acabaram (LC 214/2025, art. 542) → nota sem os dois, com ou sem CST', async () => {
    for (const cst of ['01', null]) {
      const result = await calculate(input({ factDate: '2027-03-05', operation: operation({ pisCofins: { cst } }) }),
        engine(ruleRepository([internalIcms('SP', 180000)]), { clock: new Date('2027-03-06T00:00:00Z') }));
      expect([lineOf(result, 'pis'), lineOf(result, 'cofins')]).toEqual([undefined, undefined]);
      expect(result.rules.map((rule) => rule.id)).toEqual(expect.arrayContaining(['nacional.pis.extinto-desde-2027', 'nacional.cofins.extinto-desde-2027']));
    }
  });

  it('CST 04 a 09 não destaca; sem CST → lacuna; CST 49 não calculado', async () => {
    const zero = await calculate(input({ operation: operation({ pisCofins: { cst: '06' } }) }), deps());
    expect(lineOf(zero, 'pis')).toBeUndefined();
    expect(await gapsOf(input({ operation: operation({ pisCofins: { cst: null } }) }), deps()))
      .toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', message: expect.stringContaining('CST do PIS/COFINS') })]);
    expect(await gapsOf(input({ operation: operation({ pisCofins: { cst: '49' } }) }), deps()))
      .toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED' })]);
  });

  it('CST 02 calcula pela regra', async () => {
    const result = await calculate(input({ operation: operation({ pisCofins: { cst: '02' } }) }), deps());
    expect(lineOf(result, 'cofins')).toMatchObject({ cst: '02' });
  });
});
