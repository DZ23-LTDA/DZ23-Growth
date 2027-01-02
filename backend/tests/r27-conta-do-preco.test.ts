import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  compositionEffect,
  composePrice,
  observeRules,
  PriceCompositionError,
  returnedShare,
  solveInclusive,
  solveOnTop,
  splitNet,
} from '../api/src/fiscal/price-composition/index.js';
import { bindTaxRuleResolver, calculateTaxes, canonicalJson } from '../api/src/fiscal/tax-engine/index.js';
import { fiscalEngineDependencies } from '../api/src/fiscal/tax-engine/preview.service.js';
import { InMemoryTaxRuleRepository } from '../api/src/fiscal/tax-rules/index.js';
import {
  BACKEND,
  CATALOG_RECORDED_AT,
  catalogEntries,
  catalogRepository,
  COMPANY,
  establishmentOf,
  loadScenarios,
  MATRIZ,
  officialCodeLookup,
  operationFor,
  OWNER,
  profileFor,
  recordScenarioRules,
  resolverOf,
  SOURCE_SINTETICO,
  TENANT,
} from './helpers/fiscal-cenarios.js';

import type { ComposedAmounts, EvaluateLine, LineTaxes, PriceComposition, SolvedLine } from '../api/src/fiscal/price-composition/index.js';
import type { FiscalProfileVersion } from '../api/src/fiscal/profile/fiscal-profile.types.js';
import type { TaxCalculationInput, TaxEngineDependencies } from '../api/src/fiscal/tax-engine/index.js';
import type { TaxRule } from '../api/src/fiscal/tax-rules/index.js';
import type { Scenario } from './helpers/fiscal-cenarios.js';

/*
 * R27-A2 (REQ-R27-006 a 009): a conta do preço, com e sem imposto dentro. Os valores V01 a V13, V19 e V20 são os da seção 5
 * do plano, refeitos à parte em `evidencias/R27/A2/conferencia-independente.py` (sem importar nada do DZ23).
 *
 * O avaliador de teste (`regra`) faz a conta do imposto por conta própria, com arredondamento escrito aqui; os mesmos
 * valores são conferidos depois com o motor de verdade (`calculateTaxes`). Alíquotas de ICMS e ISS: SINTETICO.
 */

const M = 1_000_000n;
/** NBR 5891 escrita à parte: n / 1.000.000, empate exato vai para o par. */
function par(n: bigint): bigint {
  const q = n / M;
  const r = (n % M) * 2n;
  return r > M || (r === M && q % 2n === 1n) ? q + 1n : q;
}

interface Aliquotas { dentro: number[]; cbs: number; ibs: number }
const PRODUTO: Aliquotas = { dentro: [180_000], cbs: 104_000, ibs: 500 };
const SERVICO: Aliquotas = { dentro: [50_000], cbs: 104_000, ibs: 500 };

function regra({ dentro, cbs, ibs }: Aliquotas): EvaluateLine {
  return (net) => {
    const s = BigInt(net);
    const base = s - dentro.reduce((soma, taxa) => soma + par(s * BigInt(taxa)), 0n);
    const peca = (taxa: number) => ({ baseCents: Number(base), ratePpm: taxa, amountCents: Number(par(base * BigInt(taxa))) });
    return { cbs: peca(cbs), ibs_uf: peca(ibs), ibs_mun: peca(ibs) };
  };
}

/** [sem imposto, base, CBS, IBS da UF, IBS do município, cliente paga]. */
const linha = (solved: SolvedLine) => [solved.netCents, solved.taxes.cbs.baseCents, solved.taxes.cbs.amountCents, solved.taxes.ibs_uf.amountCents,
  solved.taxes.ibs_mun.amountCents, solved.payableCents];

/** O insumo da nota com as partes da composição, como o serviço entrega ao motor. */
const comPreco = (input: TaxCalculationInput, value: ComposedAmounts): TaxCalculationInput => ({ ...input, items: input.items.map((item, index) => {
  const { totalCents: _total, ...net } = value.lines[index]!.net;
  return { ...item, composedPrice: { ...net, adjusted: value.lines[index]!.adjusted } };
}) });

const recusa = (code: string) => expect.objectContaining({ name: 'PriceCompositionError', code });

describe('preço sem imposto ("sem"): o imposto soma por cima', () => {
  it.each([
    ['V01', 100_000, PRODUTO, [100_000, 82_000, 8_528, 41, 41, 108_610]],
    ['V06', 88_500, PRODUTO, [88_500, 72_570, 7_547, 36, 36, 96_119]],
    ['V07', 100_000, SERVICO, [100_000, 95_000, 9_880, 48, 48, 109_976]],
    ['V11', 150_000, SERVICO, [150_000, 142_500, 14_820, 71, 71, 164_962]],
  ] as const)('%s', (_id, combinado, aliquotas, esperado) => {
    const solved = solveOnTop(combinado, regra(aliquotas as Aliquotas));
    expect(linha(solved)).toEqual(esperado);
    expect(solved).toMatchObject({ agreedCents: combinado, adjusted: [], unadjustedCents: 0 });
  });
});

describe('preço com imposto dentro ("inclui"): o cliente paga o combinado', () => {
  it.each([
    ['V02', 100_000, PRODUTO, [92_072, 75_499, 7_852, 38, 38, 100_000], []],
    ['V03 (falta 1 centavo: vai para a CBS)', 5_000, PRODUTO, [4_603, 3_774, 393, 2, 2, 5_000], ['cbs']],
    ['V04 (faltam 2 centavos: um em cada IBS)', 1_326, PRODUTO, [1_220, 1_000, 104, 1, 1, 1_326], ['ibs_uf', 'ibs_mun']],
    ['V05', 88_500, PRODUTO, [81_485, 66_818, 6_949, 33, 33, 88_500], []],
    ['V08', 100_000, SERVICO, [90_930, 86_384, 8_984, 43, 43, 100_000], []],
    ['V10', 150_000, SERVICO, [136_394, 129_574, 13_476, 65, 65, 150_000], []],
    ['V24 serviço', 20_000, SERVICO, [18_185, 17_276, 1_797, 9, 9, 20_000], []],
    ['V27 segundo item (ajuste na CBS)', 19_990, PRODUTO, [18_404, 15_091, 1_570, 8, 8, 19_990], ['cbs']],
  ] as const)('%s', (_id, combinado, aliquotas, esperado, ajustados) => {
    const solved = solveInclusive(combinado, regra(aliquotas as Aliquotas), 'tributo');
    expect(linha(solved)).toEqual(esperado);
    expect(solved.adjusted).toEqual(ajustados);
    expect(solved.unadjustedCents).toBe(0);
  });

  it('V09 (NFS-e): o centavo que não fecha fica de fora e a pessoa paga 89,99', () => {
    const solved = solveInclusive(9_000, regra(SERVICO), 'desconta');
    expect(linha(solved)).toEqual([8_183, 7_774, 808, 4, 4, 8_999]);
    expect(solved).toMatchObject({ agreedCents: 9_000, adjusted: [], unadjustedCents: 1 });
  });

  it('combinado zero: tudo zero, sem perguntar ao motor', () => {
    const motor = vi.fn(regra(PRODUTO));
    for (const solved of [solveInclusive(0, motor, 'tributo'), solveInclusive(0, motor, 'desconta'), solveOnTop(0, motor)]) {
      expect(linha(solved)).toEqual([0, 0, 0, 0, 0, 0]);
    }
    expect(motor).not.toHaveBeenCalled();
  });

  it('1 centavo: o cliente paga 1 centavo e nenhum tributo aparece do nada', () => {
    expect(linha(solveInclusive(1, regra(PRODUTO), 'tributo'))).toEqual([1, 1, 0, 0, 0, 1]);
  });

  it('alíquota zero e redução de 100 %: nada muda e nenhum centavo é jogado no tributo', () => {
    for (const combinado of [1, 7, 18_200, 99_999]) {
      const solved = solveInclusive(combinado, regra({ ...PRODUTO, cbs: 0, ibs: 0 }), 'tributo');
      expect(solved).toMatchObject({ netCents: combinado, payableCents: combinado, adjusted: [], unadjustedCents: 0 });
    }
  });

  it('o total CAI quando dois impostos sobem juntos (ICMS 7 % + DIFAL 13,5 % + FCP 2 %), e mesmo assim a busca acha o exato', () => {
    const difal = regra({ dentro: [70_000, 135_000, 20_000], cbs: 104_000, ibs: 500 });
    // O plano (4.2) afirma que o total sempre cresce. Contraexemplo: 167,74 → 181,40 e 167,75 → 181,39.
    expect(solveOnTop(16_774, difal).payableCents).toBe(18_140);
    expect(solveOnTop(16_775, difal).payableCents).toBe(18_139);
    // Conferido em Python: 167,73 → 181,37; 167,74 → 181,40; 167,75 → 181,39; 167,76 → 181,42 (não existem 181,38 nem 181,41).
    for (const [combinado, semImposto, ajustados] of [[18_138, 16_773, ['ibs_uf']], [18_139, 16_775, []], [18_140, 16_774, []], [18_141, 16_775, ['ibs_uf', 'ibs_mun']]] as const) {
      expect(solveInclusive(combinado, difal, 'tributo')).toMatchObject({ netCents: semImposto, payableCents: combinado, adjusted: ajustados });
    }
  });
});

describe('limites: inteiro em centavos do começo ao fim', () => {
  it('até o maior inteiro seguro fecha; acima dele recusa', () => {
    const maior = Number.MAX_SAFE_INTEGER;
    const solved = solveInclusive(maior, regra(PRODUTO), 'tributo');
    expect(solved.payableCents).toBe(maior);
    expect(BigInt(solved.netCents) + BigInt(solved.taxes.cbs.amountCents) + BigInt(solved.taxes.ibs_uf.amountCents) + BigInt(solved.taxes.ibs_mun.amountCents))
      .toBe(BigInt(maior));
    expect(() => solveInclusive(maior + 1, regra(PRODUTO), 'tributo')).toThrow(recusa('PRICE_COMPOSITION_AMOUNT_INVALID'));
    expect(() => solveOnTop(maior, regra(PRODUTO)), 'a soma do imposto estoura').toThrow(recusa('PRICE_COMPOSITION_AMOUNT_INVALID'));
  });

  it.each([-1, 0.5, 10.01, Number.NaN, Number.POSITIVE_INFINITY, '100' as unknown as number])('valor combinado %s é recusado', (valor) => {
    expect(() => solveInclusive(valor, regra(PRODUTO), 'tributo')).toThrow(recusa('PRICE_COMPOSITION_AMOUNT_INVALID'));
    expect(() => solveOnTop(valor, regra(PRODUTO))).toThrow(recusa('PRICE_COMPOSITION_AMOUNT_INVALID'));
  });

  it('resposta do motor negativa, quebrada ou que não bate com base × alíquota é recusada', () => {
    const certa = regra(PRODUTO);
    const com = (cbs: Partial<LineTaxes['cbs']>): EvaluateLine => (net) => {
      const taxes = certa(net);
      return { ...taxes, cbs: { ...taxes.cbs, ...cbs } };
    };
    for (const ruim of [com({ amountCents: -1 }), com({ amountCents: 1.5 }), com({ ratePpm: 1_000_001 }), com({ baseCents: -5 }), com({ amountCents: 1 })]) {
      expect(() => solveInclusive(100_000, ruim, 'tributo')).toThrow(recusa('PRICE_COMPOSITION_ENGINE_INVALID'));
    }
  });
});

describe('desconto, frete e outras despesas sem o imposto (nota)', () => {
  it.each([
    ['V05', { netCents: 81_485, agreedCents: 88_500, productCents: 100_000, discountCents: 14_500, freightCents: 3_000, otherCents: 0 }, [92_074, 13_351, 2_762]],
    ['V12 A', { netCents: 41_893, agreedCents: 45_500, productCents: 50_000, discountCents: 5_000, freightCents: 500, otherCents: 0 }, [46_037, 4_604, 460]],
    ['V12 B', { netCents: 26_392, agreedCents: 27_300, productCents: 30_000, discountCents: 3_000, freightCents: 300, otherCents: 0 }, [29_002, 2_900, 290]],
    ['V12 C', { netCents: 18_200, agreedCents: 18_200, productCents: 20_000, discountCents: 2_000, freightCents: 200, otherCents: 0 }, [20_000, 2_000, 200]],
  ])('%s', (_id, input, [produto, desconto, frete]) => {
    expect(splitNet(input)).toEqual({ productCents: produto, discountCents: desconto, freightCents: frete, insuranceCents: 0, otherCents: 0,
      totalCents: input.netCents });
  });

  it('100 % de desconto: imposto zero e a nota mostra o produto e o desconto, sem dividir por zero', () => {
    expect(splitNet({ netCents: 0, agreedCents: 0, productCents: 5_000, discountCents: 5_000, freightCents: 0, otherCents: 0 }))
      .toEqual({ productCents: 5_000, discountCents: 5_000, freightCents: 0, insuranceCents: 0, otherCents: 0, totalCents: 0 });
  });

  it('o arredondamento nunca deixa o desconto maior que o produto nem some com o produto (achados por sorteio em Python)', () => {
    // Item de 0,05 com 100 % de desconto, frete 0,43, seguro 0,56 e outras 0,52: o rateio puro daria produto 0,04 e desconto 0,05.
    expect(splitNet({ netCents: 139, agreedCents: 151, productCents: 5, discountCents: 5, freightCents: 43, insuranceCents: 56, otherCents: 52 }))
      .toEqual({ productCents: 5, discountCents: 5, freightCents: 40, insuranceCents: 51, otherCents: 48, totalCents: 139 });
    // Imposto alto por fora: o rateio puro daria produto 0,00.
    expect(splitNet({ netCents: 9, agreedCents: 13, productCents: 1, discountCents: 0, freightCents: 4, insuranceCents: 4, otherCents: 4 }))
      .toEqual({ productCents: 1, discountCents: 0, freightCents: 2, insuranceCents: 3, otherCents: 3, totalCents: 9 });
  });

  it('componentes que não somam o combinado são recusados', () => {
    expect(() => splitNet({ netCents: 900, agreedCents: 1_001, productCents: 1_000, discountCents: 0, freightCents: 0, otherCents: 0 }))
      .toThrow(recusa('PRICE_COMPOSITION_PARTS_MISMATCH'));
    expect(() => splitNet({ netCents: 900, agreedCents: 1_000, productCents: 900, discountCents: 1_000, freightCents: 1_100, otherCents: 0 }))
      .toThrow(recusa('PRICE_COMPOSITION_PARTS_MISMATCH'));
  });
});

describe('devolução parcial pelo acumulado', () => {
  const V02 = { netCents: 92_072, icmsCents: 16_573, baseCents: 75_499, cbsCents: 7_852, ibsUfCents: 38, ibsMunCents: 38 };
  const V01 = { netCents: 100_000, icmsCents: 18_000, baseCents: 82_000, cbsCents: 8_528, ibsUfCents: 41, ibsMunCents: 41 };
  const devolve = (original: typeof V01) => [0, 1_000, 2_000].map((antes) => returnedShare(original, 3_000, antes, 1_000));

  it('V19: 3 unidades vendidas com o imposto dentro, devolvidas uma a uma', () => {
    const partes = devolve(V02);
    expect(partes.map((parte) => parte.payableCents)).toEqual([33_334, 33_332, 33_334]);
    expect(partes.map((parte) => parte.cbsCents)).toEqual([2_617, 2_618, 2_617]);
    expect(partes.map((parte) => parte.ibsUfCents + parte.ibsMunCents)).toEqual([26, 24, 26]);
    expect(partes.map((parte) => parte.netCents)).toEqual([30_691, 30_690, 30_691]);
  });

  it('V20: 3 unidades vendidas "mais impostos"', () => {
    const pago = devolve(V01).map((parte) => parte.payableCents);
    expect(pago).toEqual([36_204, 36_202, 36_204]);
    expect(pago[0]! + pago[1]! + pago[2]!).toBe(108_610);
  });

  it('não devolve mais do que foi vendido nem quantidade zero, negativa ou quebrada', () => {
    expect(() => returnedShare(V01, 3_000, 2_000, 1_001)).toThrow(recusa('PRICE_RETURN_OVER_SOLD'));
    for (const [vendido, antes, agora] of [[0, 0, 1], [3_000, -1, 1], [3_000, 0, 0], [3_000, 0, -1], [3_000, 0, 1.5]] as const) {
      expect(() => returnedShare(V01, vendido, antes, agora)).toThrow(recusa('PRICE_RETURN_QUANTITY_INVALID'));
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * O motor de verdade
 * ---------------------------------------------------------------------------------------------- */

const CBS_2027 = 'nacional.cbs.referencia-2027';
/** São Paulo não tem ato sobre a base do ICMS: quem responde é a regra da empresa (R27-B1). */
const baseDoIcms = (etiqueta: string) => ({ id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', sintetico: true, taxKind: 'icms', ratePpm: null,
  match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, etiquetas: [etiqueta], motivo: 'Escolha SINTETICO: orientação do contador para o estado' });
const ICMS_SP = { id: 'empresa.icms.interna.sp.SINTETICO', sintetico: true, taxKind: 'icms', ratePpm: 180_000, match: { ufOrigin: 'SP', ufDestination: 'SP' } };

/** Catálogo de verdade, com a CBS de 2027 que a B1 carregou, e a CBS e o IBS fora da base do ICMS. */
function catalogo2027(troca: (regra: Record<string, unknown> & { id: string }) => Record<string, unknown> = (r) => r): InMemoryTaxRuleRepository {
  const repository = new InMemoryTaxRuleRepository();
  for (const entry of catalogEntries()) {
    const { id, documentFile: _file, ...content } = entry;
    repository.record(id, troca({ id, ...content }), CATALOG_RECORDED_AT);
  }
  recordScenarioRules(repository, [ICMS_SP, baseDoIcms('efeito:cbs-ibs-fora-da-base-do-icms')], OWNER);
  return repository;
}

const semId = (r: Record<string, unknown>) => {
  const { id: _id, ...content } = r;
  return content;
};
const motor = (repository: InMemoryTaxRuleRepository, reform: { selective?: boolean } = {}): TaxEngineDependencies => fiscalEngineDependencies(
  { resolve: bindTaxRuleResolver(resolverOf(repository, '2027-03-31T00:00:00.000Z'), { tenantId: TENANT, companyId: COMPANY, establishmentId: MATRIZ }), codes: officialCodeLookup() },
  { selectiveTaxTrigger: () => reform.selective ?? false, originalFactDate: null },
);

type Item = Partial<TaxCalculationInput['items'][number]> & { itemId: string };
function venda(items: Item[], options: { data?: string; servico?: boolean; header?: Partial<TaxCalculationInput['header']>; perfil?: Partial<FiscalProfileVersion> } = {}): TaxCalculationInput {
  const servico = options.servico ?? false;
  return {
    documentType: servico ? 'nfse' : 'nfe', purpose: 'normal', factDate: options.data ?? '2027-03-04', knownAt: new Date('2027-03-04T12:00:00.000Z'),
    emitter: { establishmentId: MATRIZ, uf: 'SP', cityIbge: '3550308',
      profile: profileFor(MATRIZ, { regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo', ...options.perfil }) },
    recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: servico ? '9' : '1', finalConsumer: false },
    // CST 07: o PIS e a COFINS de 2027 (tributo extinto) são da B1; aqui a operação não os destaca.
    operation: operationFor({ pisCofins: { cst: '07' }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' },
      ...(servico ? { documentType: 'nfse', cfopInternal: null, cfopInterstate: null, cfopExport: null, icms: { cst: null }, iss: { lc116: '0107', ratePpm: 50_000, retained: false } } : {}),
      ...(options.perfil?.crt === '1' || options.perfil?.crt === '4' ? { icms: { cst: null, csosn: '102' }, pisCofins: { cst: null } } : {}) }),
    header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0, ...options.header },
    items: items.map((item) => ({ description: 'Item SINTETICO', ncm: servico ? null : '94036000', cest: null, origin: servico ? null : 0, nbs: null, lc116: null,
      cclasstrib: null, indOp: null, quantity: '1', unitCents: 0, discountCents: 0, ...item })),
  };
}

function composta(result: PriceComposition): ComposedAmounts {
  if (result.kind !== 'composta') throw new Error(`esperava composta, veio ${result.kind}`);
  return result.value;
}
const resumo = (value: ComposedAmounts) => value.lines.map((l) => [l.net.totalCents, l.taxes.cbsCents, l.taxes.ibsUfCents, l.taxes.ibsMunCents, l.payableCents]);

describe('com o motor de verdade (CBS de 2027)', () => {
  const V05 = () => venda([{ itemId: 'a', quantity: '2', unitCents: 50_000, discountCents: 5_000 }], { header: { discountCents: 9_500, freightCents: 3_000 } });
  const V12 = () => venda([
    { itemId: 'A', unitCents: 50_000 },
    { itemId: 'B', unitCents: 30_000, cclasstrib: '200035' },
    { itemId: 'C', unitCents: 20_000, cclasstrib: '200003' },
  ], { header: { discountCents: 10_000, freightCents: 1_000 } });
  const V13 = () => venda(['1', '2', '3'].map((itemId) => ({ itemId, unitCents: 3_333 })), { header: { freightCents: 1_000 } });

  it.each([
    ['V01', () => venda([{ itemId: 'a', unitCents: 100_000 }]), 'sem', [[100_000, 8_528, 41, 41, 108_610]], 108_610],
    ['V02', () => venda([{ itemId: 'a', unitCents: 100_000 }]), 'inclui', [[92_072, 7_852, 38, 38, 100_000]], 100_000],
    ['V03', () => venda([{ itemId: 'a', unitCents: 5_000 }]), 'inclui', [[4_603, 393, 2, 2, 5_000]], 5_000],
    ['V04', () => venda([{ itemId: 'a', unitCents: 1_326 }]), 'inclui', [[1_220, 104, 1, 1, 1_326]], 1_326],
    ['V05', V05, 'inclui', [[81_485, 6_949, 33, 33, 88_500]], 88_500],
    ['V06', V05, 'sem', [[88_500, 7_547, 36, 36, 96_119]], 96_119],
    ['V07', () => venda([{ itemId: 'a', unitCents: 100_000 }], { servico: true }), 'sem', [[100_000, 9_880, 48, 48, 109_976]], 109_976],
    ['V08', () => venda([{ itemId: 'a', unitCents: 100_000 }], { servico: true }), 'inclui', [[90_930, 8_984, 43, 43, 100_000]], 100_000],
    ['V09', () => venda([{ itemId: 'a', unitCents: 9_000 }], { servico: true }), 'inclui', [[8_183, 808, 4, 4, 8_999]], 8_999],
    ['V10', () => venda([{ itemId: 'a', unitCents: 150_000 }], { servico: true }), 'inclui', [[136_394, 13_476, 65, 65, 150_000]], 150_000],
    ['V11', () => venda([{ itemId: 'a', unitCents: 150_000 }], { servico: true }), 'sem', [[150_000, 14_820, 71, 71, 164_962]], 164_962],
    ['V12', V12, 'inclui', [[41_893, 3_573, 17, 17, 45_500], [26_392, 900, 4, 4, 27_300], [18_200, 0, 0, 0, 18_200]], 91_000],
    ['V12 sem', V12, 'sem', [[45_500, 3_880, 19, 19, 49_418], [27_300, 931, 4, 4, 28_239], [18_200, 0, 0, 0, 18_200]], 95_857],
    ['V13', V13, 'inclui', [[3_377, 288, 1, 1, 3_667], [3_376, 288, 1, 1, 3_666], [3_376, 288, 1, 1, 3_666]], 10_999],
    ['V13 sem', V13, 'sem', [[3_667, 313, 2, 2, 3_984], [3_666, 313, 2, 2, 3_983], [3_666, 313, 2, 2, 3_983]], 11_950],
  ] as const)('%s', async (_id, input, mode, linhas, total) => {
    const value = composta(await composePrice(input(), motor(catalogo2027(semId)), { mode }));
    expect(resumo(value)).toEqual(linhas);
    expect(value.payableCents).toBe(total);
    expect(value.netCents + value.cbsCents + value.ibsCents).toBe(total);
  });

  it('V12: as partes da nota (vProd, vDesc, vFrete) somam o valor sem imposto e o motor confirma os mesmos tributos nelas', async () => {
    const value = composta(await composePrice(V12(), motor(catalogo2027(semId)), { mode: 'inclui' }));
    expect(value.lines.map((l) => [l.net.productCents, l.net.discountCents, l.net.freightCents])).toEqual([[46_037, 4_604, 460], [29_002, 2_900, 290], [20_000, 2_000, 200]]);
    // A nota: mesmo motor, com produto, desconto e frete já sem imposto, item a item.
    for (const line of value.lines) {
      const original = V12().items[line.lineIndex]!;
      const nota = await calculateTaxes(venda([{ ...original, unitCents: line.net.productCents, discountCents: line.net.discountCents }],
        { header: { freightCents: line.net.freightCents } }), motor(catalogo2027(semId)));
      const valor = (kind: string) => nota.items[0]!.taxes.find((tax) => tax.taxKind === kind)?.amountCents;
      expect([valor('cbs'), valor('ibs_uf'), valor('ibs_mun')]).toEqual([line.taxes.cbsCents, line.taxes.ibsUfCents, line.taxes.ibsMunCents]);
      expect(nota.totals.documentCents, 'vNF = valor sem imposto').toBe(line.net.totalCents);
    }
  });

  it('item com 100 % de desconto no meio da venda: paga zero e não derruba os outros', async () => {
    const value = composta(await composePrice(venda([{ itemId: 'a', unitCents: 100_000 }, { itemId: 'brinde', unitCents: 700, discountCents: 700 }]), motor(catalogo2027(semId)), { mode: 'inclui' }));
    expect(value.payableCents).toBe(100_000);
    expect(value.lines[1]).toMatchObject({ agreedCents: 0, payableCents: 0, net: { productCents: 700, discountCents: 700, totalCents: 0 } });
  });

  it('CST sem destaque (410) no regime regular: composta, sem imposto e com o mesmo valor', async () => {
    const value = composta(await composePrice(venda([{ itemId: 'a', unitCents: 100_000, cclasstrib: '410001' }]), motor(catalogo2027(semId)), { mode: 'inclui' }));
    expect(resumo(value)).toEqual([[100_000, 0, 0, 0, 100_000]]);
  });

  it('regra que falta (a CBS sem fonte) continua recusando com a lacuna do motor', async () => {
    const repository = catalogo2027((r) => semId(r.id === CBS_2027 ? { ...r, ratePpm: null, source: { ...(r.source as object), status: 'pendente_fonte' } } : r));
    await expect(composePrice(venda([{ itemId: 'a', unitCents: 100_000 }]), motor(repository), { mode: 'inclui' }))
      .rejects.toMatchObject({ code: 'TAX_CALCULATION_GAPS', gaps: [expect.objectContaining({ code: 'TAX_RULE_PENDING_OFFICIAL_SOURCE', taxKind: 'cbs' })] });
  });
});

describe('vendas sorteadas no motor de verdade', () => {
  let estado = 271;
  const dado = (min: number, max: number) => {
    estado = (estado * 48_271) % 2_147_483_647;
    return min + (estado % (max - min + 1));
  };
  const catalogoCom = (icms: number) => {
    const repository = catalogo2027(semId);
    recordScenarioRules(repository, [{ ...ICMS_SP, id: 'empresa.icms.moveis.SINTETICO', ratePpm: icms, match: { ...ICMS_SP.match, ncmPrefix: '94036000' } }], OWNER);
    return repository;
  };

  it.each([40_000, 120_000, 195_000, 220_000])('ICMS de %i ppm e ISS de 50000 ppm: paga o combinado e a nota de cada item dá os mesmos tributos', async (icms) => {
    const repository = catalogoCom(icms);
    for (let caso = 0; caso < 100; caso += 1) {
      const servico = caso % 4 === 3;
      const reducoes = servico ? ['000001', '200052', '200043', '200004'] : ['000001', '200035', '200003'];
      const items = Array.from({ length: dado(1, 5) }, (_, i) => {
        const unitCents = dado(1, 10 ** dado(1, 8));
        return { itemId: `i${i}`, unitCents, discountCents: dado(0, 2) === 0 ? dado(0, unitCents - 1) : 0, cclasstrib: reducoes[dado(0, reducoes.length - 1)]! };
      });
      const liquido = items.reduce((soma, item) => soma + item.unitCents - item.discountCents, 0);
      const header = { discountCents: dado(0, 1) === 0 ? dado(0, liquido) : 0, freightCents: servico ? 0 : dado(0, 3_000), otherCents: servico ? 0 : dado(0, 300) };
      const value = composta(await composePrice(venda(items, { servico, header }), motor(repository), { mode: 'inclui' }));
      const combinado = liquido - header.discountCents + header.freightCents + header.otherCents;
      expect(value.payableCents + value.unadjustedCents, `caso ${caso}`).toBe(combinado);
      if (!servico) expect(value.payableCents).toBe(combinado);
      expect(value.unadjustedCents).toBeLessThanOrEqual(3 * items.length);
      expect(value.lines.reduce((soma, l) => soma + l.payableCents, 0)).toBe(value.payableCents);
      expect(value.netCents + value.cbsCents + value.ibsCents).toBe(value.payableCents);
      for (const line of value.lines.filter((l) => l.agreedCents > 0)) {
        const nota = await calculateTaxes(venda([{ ...items[line.lineIndex]!, unitCents: line.net.productCents, discountCents: 0 }],
          { servico, header: { discountCents: line.net.discountCents, freightCents: line.net.freightCents, otherCents: line.net.otherCents } }), motor(repository));
        expect(nota.totals.documentCents, `caso ${caso}: vNF`).toBe(line.net.totalCents);
        for (const [kind, valor] of [['cbs', line.taxes.cbsCents], ['ibs_uf', line.taxes.ibsUfCents], ['ibs_mun', line.taxes.ibsMunCents]] as const) {
          expect(valor - nota.totals[kind].amountCents, `caso ${caso}: ${kind}`).toBe(line.adjusted.includes(kind) ? 1 : 0);
        }
      }
    }
  }, 120_000);

  it('venda de 200 linhas responde rápido', async () => {
    const items = Array.from({ length: 200 }, (_, i) => ({ itemId: `i${i}`, unitCents: dado(1, 5_000_000), cclasstrib: ['000001', '200035', '200003'][i % 3]! }));
    const input = venda(items, { header: { discountCents: 9_999, freightCents: 5_000 } });
    const dependencies = motor(catalogoCom(180_000));
    const inicio = performance.now();
    const value = composta(await composePrice(input, dependencies, { mode: 'inclui' }));
    const ms = performance.now() - inicio;
    expect(value.lines).toHaveLength(200);
    expect(value.payableCents).toBe(items.reduce((soma, item) => soma + item.unitCents, 0) - 9_999 + 5_000);
    // Medido: ver evidencias/R27/A2/DESEMPENHO.txt. O teto é folgado para não falhar em máquina ocupada.
    expect(ms).toBeLessThan(3_000);
  });
});

/* ------------------------------------------------------------------------------------------------
 * sem_efeito: 2026, Simples na guia única e MEI
 * ---------------------------------------------------------------------------------------------- */

const SIMPLES = { regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' } as const;
const MEI = { ...SIMPLES, regime: 'mei', crt: '4' } as const;
const semAliquota2027 = (r: Record<string, unknown> & { id: string }) => semId(/desde-2027\.(?:simples-nacional|mei)$/u.test(r.id)
  ? { ...r, ratePpm: null, source: { ...(r.source as object), status: 'oficial' } } : r);

describe('sem efeito no preço: quem decide é a regra vigente na data do fato', () => {
  it.each([
    ['Lucro Real em 31/12/2026', '2026-12-31', {}, 'regra_so_informativa'],
    ['Simples em 31/12/2026', '2026-12-31', SIMPLES, 'guia_unica'],
    ['MEI em 31/12/2026', '2026-12-31', MEI, 'mei'],
    ['Simples na guia única em 01/03/2027 (V32)', '2027-03-01', SIMPLES, 'guia_unica'],
    ['MEI em 01/03/2027 (V32)', '2027-03-01', MEI, 'mei'],
  ] as const)('%s', async (_nome, data, perfil, reason) => {
    const input = venda([{ itemId: 'a', unitCents: 100_000 }], { data, perfil });
    for (const mode of ['inclui', 'sem'] as const) {
      expect(await composePrice(input, motor(catalogo2027(semAliquota2027)), { mode })).toEqual({ kind: 'sem_efeito', reason });
    }
  });

  it('a mesma venda no Lucro Real um dia depois tem efeito: nada no código olha o ano', async () => {
    const result = await composePrice(venda([{ itemId: 'a', unitCents: 100_000 }], { data: '2027-03-01' }), motor(catalogo2027(semId)), { mode: 'inclui' });
    expect(result.kind).toBe('composta');
  });

  const rule = (patch: Partial<TaxRule>): TaxRule => ({ id: 'r', version: 1, taxKind: 'cbs', scope: { kind: 'nacional' }, match: {}, ratePpm: 1, baseReductionPpm: 0, mvaPpm: null,
    cst: null, csosn: null, cstIbsCbs: null, validFrom: '2020-01-01', validTo: null, recordedAt: '2020-01-01T00:00:00.000Z', supersededAt: null, source: SOURCE_SINTETICO, scenarios: [], ...patch });

  it('decisão pela etiqueta e pela alíquota da regra', () => {
    const real = { regime: 'lucro_real', ibsCbsRegime: 'regular' } as const;
    const informativa = rule({ scenarios: ['efeito:destaque-sem-recolhimento'] });
    const guia = rule({ ratePpm: null, scenarios: ['efeito:apurado-na-guia-unica'] });
    expect(compositionEffect(real, [informativa])).toEqual({ kind: 'sem_efeito', reason: 'regra_so_informativa' });
    expect(compositionEffect(real, [informativa, rule({ taxKind: 'ibs_uf' })]), 'uma regra que cobra basta').toEqual({ kind: 'com_efeito' });
    expect(compositionEffect(SIMPLES, [guia])).toEqual({ kind: 'sem_efeito', reason: 'guia_unica' });
    expect(compositionEffect(MEI, [rule({ ratePpm: null, scenarios: ['efeito:grupo-nao-informado'] })])).toEqual({ kind: 'sem_efeito', reason: 'mei' });
  });

  it('Simples por fora: vale a regra geral, mesmo com a da guia única consultada antes', () => {
    const porFora = { ...SIMPLES, ibsCbsRegime: 'simples_hibrido' } as const;
    const guia = rule({ id: 'guia', ratePpm: null, scenarios: ['efeito:apurado-na-guia-unica'] });
    expect(compositionEffect(porFora, [guia, rule({ id: 'geral' })])).toEqual({ kind: 'com_efeito' });
    expect(() => compositionEffect(SIMPLES, [guia, rule({ id: 'geral', scenarios: ['efeito:inventado'] })])).toThrow(recusa('PRICE_COMPOSITION_EFFECT_UNKNOWN'));
  });

  it('na dúvida, recusa: sem regra, etiqueta desconhecida, regra de guia única para quem optou por fora, regra sem alíquota no Lucro Real', () => {
    const real = { regime: 'lucro_real', ibsCbsRegime: 'regular' } as const;
    const guia = rule({ ratePpm: null, scenarios: ['efeito:apurado-na-guia-unica'] });
    for (const [perfil, regras] of [
      [real, []], [real, [rule({ scenarios: ['efeito:inventado'] })]], [{ ...SIMPLES, ibsCbsRegime: 'simples_hibrido' }, [guia]], [real, [rule({ ratePpm: null })]],
      [real, [rule({ source: { ...SOURCE_SINTETICO, status: 'pendente_fonte' } })]],
    ] as const) {
      expect(() => compositionEffect(perfil, regras)).toThrow(recusa('PRICE_COMPOSITION_EFFECT_UNKNOWN'));
    }
  });
});

describe('o caminho de hoje não muda: cenários do motor, byte a byte', () => {
  // R27-B1: cenários com CBS e IBS cobrados têm efeito no preço e ficam no teste logo abaixo.
  const calculam = loadScenarios().filter((scenario) => scenario.esperado && scenario.esperado.totais.aPagar === undefined);
  const cobram = loadScenarios().filter((scenario) => scenario.esperado?.totais.aPagar !== undefined);
  const entrada = (scenario: Scenario): TaxCalculationInput => {
    const id = establishmentOf(scenario.estabelecimento);
    const goods = scenario.entrada.documentType !== 'nfse';
    return { documentType: scenario.entrada.documentType, purpose: scenario.entrada.purpose ?? 'normal', factDate: scenario.entrada.factDate ?? '2026-12-10',
      knownAt: new Date(scenario.entrada.knownAt), emitter: { establishmentId: id, ...scenario.entrada.emitter, profile: profileFor(id, scenario.perfil) },
      recipient: scenario.entrada.recipient, operation: operationFor(scenario.operacao),
      header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0, ...scenario.entrada.header } as TaxCalculationInput['header'],
      items: scenario.entrada.items.map((item) => ({ description: 'Item SINTETICO', ncm: null, cest: null, origin: goods ? 0 : null, nbs: null, lc116: null, cclasstrib: null,
        indOp: null, quantity: '1', unitCents: 0, discountCents: 0, ...item })) as TaxCalculationInput['items'] };
  };
  const deps = (scenario: Scenario): TaxEngineDependencies => {
    const repository = catalogRepository();
    recordScenarioRules(repository, scenario.regras);
    return fiscalEngineDependencies({ resolve: bindTaxRuleResolver(resolverOf(repository, scenario.relogio),
      { tenantId: TENANT, companyId: COMPANY, establishmentId: establishmentOf(scenario.estabelecimento) }), codes: officialCodeLookup() },
    { selectiveTaxTrigger: () => scenario.reforma?.selectiveTaxTrigger ?? false, originalFactDate: scenario.reforma?.originalFactDate ?? null });
  };

  it('há cenários de 2026 de sobra (o teste não passa vazio)', () => expect(calculam.length).toBeGreaterThan(15));

  it.each(calculam.map((scenario) => [scenario.id, scenario] as const))('cenário %s: sem efeito, e o cálculo de hoje fica idêntico', async (_id, scenario) => {
    const input = entrada(scenario);
    const insumoAntes = canonicalJson(input);
    const antes = canonicalJson(await calculateTaxes(input, deps(scenario)));
    for (const mode of ['inclui', 'sem'] as const) expect(await composePrice(input, deps(scenario), { mode })).toMatchObject({ kind: 'sem_efeito' });
    expect(canonicalJson(await calculateTaxes(input, observeRules(deps(scenario)).dependencies)), 'com as regras lembradas').toBe(antes);
    expect(canonicalJson(await calculateTaxes(input, deps(scenario)))).toBe(antes);
    expect(canonicalJson(input), 'o insumo não é alterado').toBe(insumoAntes);
  });

  it.each(cobram.map((scenario) => [scenario.id, scenario] as const))('cenário %s: com CBS e IBS cobrados, a composição paga o total do motor e, no modo inclui, o preço combinado', async (_id, scenario) => {
    const input = entrada(scenario);
    const { documento, aPagar } = scenario.esperado!.totais;
    expect(composta(await composePrice(input, deps(scenario), { mode: 'sem' })).payableCents).toBe(aPagar);
    const inclui = composta(await composePrice(input, deps(scenario), { mode: 'inclui' }));
    expect(inclui.payableCents).toBe(documento);
    const nota = await calculateTaxes(comPreco(input, inclui), deps(scenario));
    expect(nota.totals.payableCents, 'a nota dá o preço combinado, sem um centavo de diferença').toBe(documento);
  });

  it.each([
    ['V02', 100_000, [100_000]], ['V03: o centavo vai para a CBS', 5_000, [5_000]], ['V04: um centavo em cada IBS', 1_326, [1_326]],
    ['V27', 29_980, [9_990, 19_990]], ['preços miúdos', 3_333, [1, 7, 99, 1_326, 1_900]],
  ])('%s: a nota com o preço composto dá exatamente o que o cliente paga, no total e em cada linha', async (_nome, total, precos) => {
    const input = venda(precos.map((unitCents, index) => ({ itemId: `i${index}`, unitCents })));
    const value = composta(await composePrice(input, motor(catalogo2027(semId)), { mode: 'inclui' }));
    const nota = await calculateTaxes(comPreco(input, value), motor(catalogo2027(semId)));
    expect([value.payableCents, nota.totals.payableCents]).toEqual([total, total]);
    expect(nota.items.map((item) => item.payableCents)).toEqual(precos);
    expect(nota.items.map((item) => item.taxes.filter((tax) => ['cbs', 'ibs_uf', 'ibs_mun'].includes(tax.taxKind)).map((tax) => tax.amountCents)))
      .toEqual(value.lines.map((line) => [line.taxes.cbsCents, line.taxes.ibsUfCents, line.taxes.ibsMunCents]));
  });

  it('desconto, frete e outras despesas: a nota leva as partes da composição e fecha com o combinado', async () => {
    const input = venda([{ itemId: 'a', unitCents: 33_333, quantity: '3', discountCents: 1_001 }, { itemId: 'b', unitCents: 5_000 }], { header: { freightCents: 1_999, otherCents: 777 } });
    const value = composta(await composePrice(input, motor(catalogo2027(semId)), { mode: 'inclui' }));
    const nota = await calculateTaxes(comPreco(input, value), motor(catalogo2027(semId)));
    expect(nota.totals.payableCents).toBe(99_999 - 1_001 + 5_000 + 1_999 + 777);
    expect(nota.items.map((item) => [item.grossCents, item.allocated.freightCents, item.allocated.otherCents])).toEqual(value.lines.map(({ net }) => [net.productCents, net.freightCents, net.otherCents]));
  });

  it('composição quebrada não vira nota: só em parte dos itens, centavo repetido ou centavo em tributo que a linha não cobra', async () => {
    const input = venda([{ itemId: 'a', unitCents: 5_000 }, { itemId: 'b', unitCents: 5_000 }]);
    const pronto = comPreco(input, composta(await composePrice(input, motor(catalogo2027(semId)), { mode: 'inclui' })));
    const [a, b] = pronto.items;
    const recusado = async (entrada: TaxCalculationInput, repository = catalogo2027(semId)) => expect(calculateTaxes(entrada, motor(repository))).rejects.toMatchObject({ code: 'TAX_CALCULATION_INPUT_INVALID' });
    await recusado({ ...pronto, items: [a!, input.items[1]!] });
    await recusado({ ...pronto, items: [{ ...a!, composedPrice: { ...a!.composedPrice!, adjusted: ['cbs', 'cbs'] } }, b!] });
    await recusado({ ...pronto, factDate: '2026-12-31', items: [{ ...a!, composedPrice: { ...a!.composedPrice!, adjusted: ['cbs'] } }, b!] });
  });

  it('observeRules pergunta cada regra uma vez só e devolve as de CBS e IBS', async () => {
    const scenario = calculam.find((entry) => entry.id === '03')!;
    const base = deps(scenario);
    const resolve = vi.fn(base.resolve);
    const observado = observeRules({ ...base, resolve });
    await calculateTaxes(entrada(scenario), observado.dependencies);
    const primeira = resolve.mock.calls.length;
    await calculateTaxes(entrada(scenario), observado.dependencies);
    expect(resolve.mock.calls.length).toBe(primeira);
    expect(observado.onTopRules().map((r) => r.taxKind).sort()).toEqual(['cbs', 'ibs_mun', 'ibs_uf']);
  });

  /* R-27-06: IPI e ICMS-ST na cobrança. Pronto, desligado; quem liga é a D7. */
  it('R-27-06: ligado, o cliente paga o total da nota também em 2026 (IPI do cenário 07 e ST do cenário 05)', async () => {
    for (const [id, kind] of [['07', 'ipi'], ['05', 'icms_st']] as const) {
      const scenario = calculam.find((entry) => entry.id === id)!;
      const nota = (await calculateTaxes(entrada(scenario), deps(scenario))).totals;
      expect(nota[kind].amountCents).toBeGreaterThan(0);
      const value = composta(await composePrice(entrada(scenario), deps(scenario), { mode: 'sem', otherOnTop: 'soma' }));
      expect(value.payableCents, `cenário ${id}: cobra o vNF`).toBe(nota.documentCents);
      expect(value.otherOnTopCents).toBe(nota[kind].amountCents);
      expect([value.cbsCents, value.ibsCents], 'o destaque de 2026 não é cobrado').toEqual([0, 0]);
      expect(value.lines[0]!.otherOnTop).toEqual([{ taxKind: kind, amountCents: nota[kind].amountCents }]);
    }
  });

  it('R-27-06: ligado, venda sem IPI nem ST continua sem efeito em 2026', async () => {
    const scenario = calculam.find((entry) => entry.id === '03')!;
    expect(await composePrice(entrada(scenario), deps(scenario), { mode: 'sem', otherOnTop: 'soma' })).toEqual({ kind: 'sem_efeito', reason: 'regra_so_informativa' });
  });
});

describe('tributo por fora em geral (R-27-06), desligado por padrão', () => {
  it('IPI em venda com CBS cobrada: recusa com o motivo, não esconde', async () => {
    const input = venda([{ itemId: 'a', unitCents: 100_000 }]);
    input.operation = operationFor({ pisCofins: { cst: '07' }, ipi: { cst: '50', useTipi: true }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } });
    const dependencies = motor(catalogo2027(semId), { selective: false });
    await expect(composePrice(input, dependencies, { mode: 'inclui' })).rejects.toMatchObject({ code: 'PRICE_COMPOSITION_OTHER_ON_TOP_NOT_ENABLED' });
    // V01 + IPI de 3,25 % (TIPI): 1.000,00 + 32,50 + 85,28 + 0,41 + 0,41.
    const value = composta(await composePrice(input, dependencies, { mode: 'sem', otherOnTop: 'soma' }));
    expect(value).toMatchObject({ netCents: 100_000, otherOnTopCents: 3_250, cbsCents: 8_528, ibsCents: 82, payableCents: 111_860 });
    const dentro = composta(await composePrice(input, dependencies, { mode: 'inclui', otherOnTop: 'soma' }));
    // "Inclui" é sobre CBS e IBS: o IPI soma por cima do combinado, como o banco exige (PRICE_COMPOSITION_MODE_MISMATCH).
    expect(dentro.netCents + dentro.cbsCents + dentro.ibsCents).toBe(100_000);
    expect(dentro).toMatchObject({ netCents: 92_072, otherOnTopCents: 2_992, payableCents: 102_992 });
    const nota = await calculateTaxes(comPreco(input, dentro), dependencies);
    expect(nota.totals.payableCents, 'a nota dá o mesmo').toBe(102_992);
  });

  it('o IPI e a ST não entram na busca do preço: somam por cima, e nunca recebem o centavo que falta', () => {
    const soIpi: EvaluateLine = (net) => ({ cbs: { baseCents: 0, ratePpm: 0, amountCents: 0 }, ibs_uf: { baseCents: 0, ratePpm: 0, amountCents: 0 },
      ibs_mun: { baseCents: 0, ratePpm: 0, amountCents: 0 }, otherOnTop: [{ taxKind: 'ipi', amountCents: Number(par(BigInt(net) * 100_000n)) }] });
    for (const residue of ['tributo', 'desconta'] as const) {
      expect(solveInclusive(110, soIpi, residue)).toMatchObject({ netCents: 110, payableCents: 121, adjusted: [], unadjustedCents: 0 });
      expect(solveInclusive(6, soIpi, residue)).toMatchObject({ netCents: 6, payableCents: 7, adjusted: [], unadjustedCents: 0 });
    }
  });
  it('com IPI, todo preço fecha: o cliente paga o combinado mais o IPI', () => {
    const comIpi: EvaluateLine = (net) => ({ ...regra({ dentro: [], cbs: 104_000, ibs: 500 })(net), otherOnTop: [{ taxKind: 'ipi', amountCents: Number(par(BigInt(net) * 100_000n)) }] });
    for (let combinado = 1; combinado <= 3_000; combinado += 1) {
      const solved = solveInclusive(combinado, comIpi, 'tributo');
      expect(solved.payableCents).toBe(combinado + Number(par(BigInt(solved.netCents) * 100_000n)));
      expect(solved.netCents + solved.taxes.cbs.amountCents + solved.taxes.ibs_uf.amountCents + solved.taxes.ibs_mun.amountCents).toBe(combinado);
    }
  });
});

describe('vigia da pasta: um cálculo só, sem relógio, sem ano, sem conta quebrada', () => {
  const pasta = join(BACKEND, 'api', 'src', 'fiscal', 'price-composition');
  const fontes = readdirSync(pasta).filter((name) => name.endsWith('.ts'))
    .map((name) => [name, readFileSync(join(pasta, name), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, '')] as const);

  it.each([
    ['relógio', /\bnew\s+Date\b|\bDate\s*\.|\bnow\s*\(/u],
    ['ano no código', /(?<![\w.$])20[2-3]\d(?![\w$])|FullYear/u],
    ['ponto flutuante', /\bMath\.|parseFloat|toFixed|(?<![\w$])\d+\.\d/u],
    ['conta de imposto fora do motor', /\btaxOf\b|\bgrossUpBase\b|\breduceBase\b/u],
    ['alíquota escrita no código', /\b10_?4_?000\b|\b10_?5_?000\b|\b180_?000\b|1[.,]0861/u],
  ])('nada de %s', (_nome, proibido) => {
    expect(fontes.length).toBeGreaterThanOrEqual(5);
    for (const [name, source] of fontes) expect(source, name).not.toMatch(proibido);
  });

  it('o erro tem código, estado HTTP e diz o que fazer em português', () => {
    const error = new PriceCompositionError('PRICE_COMPOSITION_NOT_CLOSABLE');
    expect(error).toMatchObject({ statusCode: 422, expose: true });
    expect(error.message).toMatch(/centavo/u);
  });
});
