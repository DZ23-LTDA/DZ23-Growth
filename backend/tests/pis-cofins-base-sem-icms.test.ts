import { describe, expect, it } from 'vitest';

import { PIS_COFINS_BASE_REVIEW, pisCofinsBaseCents } from '../api/src/fiscal/tax-engine/index.js';
import { calculateGasTaxes } from '../api/src/fiscal/tax-engine/gas/index.js';
import { calculateTelecomTaxes } from '../api/src/fiscal/tax-engine/telecom/index.js';
import { operationFor } from './helpers/fiscal-cenarios.js';
import { calculate, engine, input, internalIcms, item, lineOf, operation, profile, ruleRepository } from './helpers/tax-engine-fixtures.js';
import { ANAPOLIS, FACT_DATE, GOIANIA, KNOWN_AT, MATRIZ, calculateOk, internalRule, transportDeps, transportInput, transportOperation, transportProfile, transportRepository } from './helpers/transport-tax-fixtures.js';
import { utilityCodes } from './helpers/utility-fixtures.js';

/*
 * Base do PIS e da COFINS sem o ICMS destacado: Lei 10.637/2002, art. 1º, § 3º, XIV; Lei 10.833/2003, art. 1º, § 3º, XIII; IN RFB
 * 2.121/2022, art. 26, XII e parágrafo único; STF, Tema 69. Os valores esperados foram feitos à mão, em centavos. Dados SINTETICOS.
 */
const PRESUMIDO = profile();
const REAL = profile({ regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo' });
const SIMPLES = profile({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' });
const deps = (clock?: string) => engine(ruleRepository([internalIcms('SP', 180_000)]), clock ? { clock: new Date(clock) } : {});
type Pedido = NonNullable<Parameters<typeof input>[0]>;
/** [base, PIS, COFINS] da nota; null = sem as linhas. */
async function conta(perfil: typeof PRESUMIDO, pedido: Pedido = {}, regras = deps()): Promise<[number, number, number] | null> {
  const result = await calculate(input({ ...pedido, emitter: { profile: perfil } }), regras);
  const pis = lineOf(result, 'pis');
  const cofins = lineOf(result, 'cofins');
  if (!pis && !cofins) return null;
  expect(cofins!.baseCents).toBe(pis!.baseCents);
  return [pis!.baseCents, pis!.amountCents, cofins!.amountCents];
}

describe('NF-e e NFC-e: a base do PIS e da COFINS não leva o ICMS destacado', () => {
  it('venda de 15.000,00 com ICMS de 2.700,00: base de 12.300,00 no Presumido e no Real', async () => {
    const items = [item({ unitCents: 1_500_000 })];
    expect(await conta(PRESUMIDO, { items })).toEqual([1_230_000, 7_995, 36_900]);
    expect(await conta(REAL, { items })).toEqual([1_230_000, 20_295, 93_480]);
  });

  it('com desconto, frete, seguro e outras despesas: 1.020,00 menos ICMS de 183,60', async () => {
    const header = { freightCents: 2_000, insuranceCents: 500, otherCents: 500, discountCents: 1_000 };
    expect(await conta(PRESUMIDO, { header })).toEqual([83_640, 544, 2_509]);
    expect(await conta(REAL, { header })).toEqual([83_640, 1_380, 6_357]);
  });

  it('com redução de base de 33,33 %: sai o ICMS destacado, de 120,01, e não o da base cheia', async () => {
    const reduzida = operation({ icms: { cst: '20', baseReductionPpm: 333_300 } });
    expect(await conta(PRESUMIDO, { operation: reduzida })).toEqual([87_999, 572, 2_640]);
    expect(await conta(REAL, { operation: reduzida })).toEqual([87_999, 1_452, 6_688]);
  });

  it.each(['40', '41', '50', '60'])('CST %s do ICMS, sem ICMS próprio destacado: a base é o valor da operação', async (cst) => {
    expect(await conta(PRESUMIDO, { operation: operation({ icms: { cst } }) })).toEqual([100_000, 650, 3_000]);
    expect(await conta(REAL, { operation: operation({ icms: { cst } }) })).toEqual([100_000, 1_650, 7_600]);
  });

  it('cada item tira só o próprio ICMS', async () => {
    const result = await calculate(input({ items: [item(), item({ itemId: 'item-2', unitCents: 33_333 })] }), deps());
    expect(result.items.map((row) => row.taxes.find((tax) => tax.taxKind === 'pis')!.baseCents)).toEqual([82_000, 27_333]);
    expect(result.totals.pis).toEqual({ baseCents: 109_333, amountCents: 533 + 178 });
  });

  it('IPI dentro da base do ICMS: sai o ICMS destacado (198,00) e o IPI continua fora', async () => {
    const venda = { operation: operation({ ipi: { cst: '50', useTipi: true } }), recipient: { kind: 'pf', icmsTaxpayer: '9', finalConsumer: true } } as const;
    expect(await conta(PRESUMIDO, venda)).toEqual([80_200, 521, 2_406]);
  });

  it('FCP próprio continua na base: só o ICMS sai', async () => {
    const regras = engine(ruleRepository([internalIcms('SP', 180_000), ['empresa.fcp.sp.SINTETICO', { taxKind: 'fcp', match: { ufDestination: 'SP' }, ratePpm: 20_000 }]]));
    expect(await conta(PRESUMIDO, {}, regras)).toEqual([82_000, 533, 2_460]);
  });

  it('Simples Nacional: nada é destacado, antes e depois', async () => {
    const venda = operation({ icms: { cst: null, csosn: '102' }, pisCofins: { cst: null } });
    expect(await conta(SIMPLES, { operation: venda })).toBeNull();
    expect(await conta(SIMPLES, { operation: venda, factDate: '2027-02-28' }, deps('2027-03-02T00:00:00Z'))).toBeNull();
  });

  it('pela data do fato: dezembro de 2026 até 28/02/2027 sem o ICMS; em 01/03/2027 os dois acabaram', async () => {
    const regras = deps('2027-03-02T00:00:00Z');
    for (const factDate of ['2026-12-01', '2026-12-31', '2027-01-01', '2027-02-28']) {
      expect(await conta(PRESUMIDO, { factDate }, regras), factDate).toEqual([82_000, 533, 2_460]);
      expect(await conta(REAL, { factDate }, regras), factDate).toEqual([82_000, 1_353, 6_232]);
    }
    expect(await conta(PRESUMIDO, { factDate: '2027-03-01' }, regras)).toBeNull();
    expect(await conta(REAL, { factDate: '2027-03-01' }, regras)).toBeNull();
  });

  it('a conferência avisa quando há FCP ou ICMS-ST pago antes: eles ficam na base até o contador confirmar', async () => {
    const avisos = async (pedido: Pedido, regras = deps()) => (await calculate(input({ ...pedido, emitter: { profile: PRESUMIDO } }), regras)).items[0]!.warnings;
    const fcp = engine(ruleRepository([internalIcms('SP', 180_000), ['empresa.fcp.sp.SINTETICO', { taxKind: 'fcp', match: { ufDestination: 'SP' }, ratePpm: 20_000 }]]));
    expect(await avisos({}, fcp)).toContain(PIS_COFINS_BASE_REVIEW);
    expect(await avisos({ operation: operation({ icms: { cst: '60' } }) })).toContain(PIS_COFINS_BASE_REVIEW);
    expect(await avisos({})).not.toContain(PIS_COFINS_BASE_REVIEW);
  });

  it('linha só informativa, ICMS-ST, DIFAL e FCP não saem da base', () => {
    const linha = (taxKind: string, amountCents: number, informative = false) => ({ taxKind, amountCents, informative }) as never;
    expect(pisCofinsBaseCents(100_000, [linha('icms', 18_000), linha('icms_st', 5_000), linha('icms_difal', 6_000), linha('fcp', 2_000)])).toBe(82_000);
    expect(pisCofinsBaseCents(100_000, [linha('icms', 1_250, true)])).toBe(100_000);
  });
});

describe('NFCom, NFGas e CT-e: a mesma base', () => {
  const GO = internalRule('GO', 170_000);
  const servico = (documentType: 'nfcom' | 'nfgas', cfopInternal: string, cst = '00') => operationFor({ name: 'Serviço SINTETICO', documentType, cfopInternal, cfopInterstate: null,
    cfopExport: null, icms: { cst }, pisCofins: { cst: '01' }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } });
  const comum = { factDate: FACT_DATE, knownAt: KNOWN_AT, consumer: { uf: 'GO', cityIbge: ANAPOLIS },
    establishment: { id: MATRIZ, uf: 'GO', cityIbge: GOIANIA, profile: transportProfile() } };
  const nfcom = (cst?: string) => calculateTelecomTaxes({ ...comum, operation: servico('nfcom', '5307', cst), items: [{ itemId: 'linha-1', valueCents: 10_000, cClass: '0801201', fustFunttel: false }] },
    { ...transportDeps(transportRepository([GO])), codes: utilityCodes() });

  it('NFCom de 100,00 com ICMS de 17,00: base de 83,00 no XML e no retrato', async () => {
    const nota = await nfcom();
    if (!nota.ok) throw new Error(JSON.stringify(nota.gaps));
    expect(nota.items[0]).toMatchObject({ pis: { vBC_cents: 8_300, vPIS_cents: 54 }, cofins: { vBC_cents: 8_300, vCOFINS_cents: 249 } });
    const isenta = await nfcom('40');
    if (!isenta.ok) throw new Error(JSON.stringify(isenta.gaps));
    expect(isenta.items[0]).toMatchObject({ pis: { vBC_cents: 10_000, vPIS_cents: 65 }, cofins: { vBC_cents: 10_000, vCOFINS_cents: 300 } });
  });

  it('NFGas de 262,60 com ICMS de 44,64: base de 217,96', async () => {
    const nota = await calculateGasTaxes({ ...comum, operation: servico('nfgas', '5258'), items: [{ itemId: 'gas-1', valueCents: 26_260 }] }, transportDeps(transportRepository([GO])));
    if (!nota.ok) throw new Error(JSON.stringify(nota.gaps));
    expect(nota.items[0]).toMatchObject({ pis: { vBC_cents: 21_796, vPIS_cents: 142 }, cofins: { vBC_cents: 21_796, vCOFINS_cents: 654 } });
  });

  it('CT-e de 1.000,00 com ICMS de 170,00: base de 830,00; a CBS de teste parte do valor sem os três', async () => {
    const regras = transportDeps(transportRepository([GO]));
    const frete = await calculateOk(transportInput(), regras);
    expect(frete.pisCofins.map((row) => [row.taxKind, row.baseCents, row.amountCents])).toEqual([['pis', 83_000, 540], ['cofins', 83_000, 2_490]]);
    expect(frete.ibsCbs.parts[0]!.baseCents).toBe(100_000 - 17_000 - 540 - 2_490);
    const isento = await calculateOk(transportInput({ operation: transportOperation({ icms: { cst: '40' } }) }), regras);
    expect(isento.pisCofins.map((row) => row.baseCents)).toEqual([100_000, 100_000]);
  });
});
