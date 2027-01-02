import { describe, expect, it } from 'vitest';

import { reduceBase, taxOf } from '../shared/src/fiscal-math.js';
import { calculateTransportTaxes, TransportTaxInputError } from '../api/src/fiscal/tax-engine/transport/index.js';
import {
  ANAPOLIS,
  BRASILIA,
  CAMPINAS,
  GOIANIA,
  KNOWN_AT,
  SAO_PAULO,
  calculateOk,
  catalogRate,
  gapsOf,
  internalRule,
  repositoryWithoutInterstate,
  transportDeps,
  transportInput,
  transportOperation,
  transportProfile,
  transportRepository,
} from './helpers/transport-tax-fixtures.js';

/*
 * F4-M2 (REQ-F4-108): ICMS da prestação de transporte (LC 87/1996) e IBS/CBS do CT-e (LC 214/2025; NT CT-e 2025.001).
 * Alíquotas da EMPRESA são SINTETICAS (o contador valida); alíquotas legais vêm do catálogo real (`catalogRate`).
 */

const GO_INTERNA = internalRule('GO', 170_000);
const PIS = () => catalogRate('nacional.pis.cumulativo.lucro-presumido');
const COFINS = () => catalogRate('nacional.cofins.cumulativa.lucro-presumido');
const CBS_2026 = () => catalogRate('nacional.cbs.ano-teste-2026');
const IBS_UF_2026 = () => catalogRate('nacional.ibs-uf.ano-teste-2026');

describe('F4-M2: ICMS da prestação de transporte', () => {
  it('prestação interna GO→GO com regra sintética de 170000 ppm: vBC = vTPrest e vICMS = taxOf', async () => {
    const result = await calculateOk(transportInput(), transportDeps(transportRepository([GO_INTERNA])));
    expect(result.icms).toMatchObject({ group: 'ICMS00', cst: '00', ufDue: 'GO', scope: 'interna', vBC_cents: 100_000, pICMS_ppm: 170_000,
      vICMS_cents: taxOf(100_000, 170_000) });
    expect(result.icms.xml).toEqual({ ICMS00: { CST: '00', vBC_cents: 100_000, pICMS_ppm: 170_000, vICMS_cents: 17_000 } });
    expect(result.icms.ruleVersionIds).toEqual(['empresa.icms.interna.go.SINTETICO@v1']);
    expect(result.icms.basis.join(' ')).toContain('art. 11, II, "a"');
    expect(result.icms.basis.join(' ')).toContain('art. 13, III');
  });

  it('prestação GO→SP interestadual: alíquota da regra nacional da RSF 22/1989 (lida do catálogo), nunca número no código', async () => {
    const input = transportInput({ service: { cfop: '6353', endUf: 'SP', endCityIbge: SAO_PAULO, taker: { uf: 'SP', icmsContributor: true } } });
    const result = await calculateOk(input, transportDeps(transportRepository([GO_INTERNA])));
    const rate = catalogRate('nacional.icms.interestadual.geral');
    expect(result.icms).toMatchObject({ group: 'ICMS00', scope: 'interestadual', ufDue: 'GO', pICMS_ppm: rate, vICMS_cents: taxOf(100_000, rate) });
    expect(result.icms.ruleVersionIds).toEqual(['nacional.icms.interestadual.geral@v1']);
  });

  it('prestação SP→GO (Sul/Sudeste para Centro-Oeste) usa o par de 7% da RSF 22/1989, parágrafo único, II', async () => {
    const input = transportInput({ establishment: { uf: 'SP', cityIbge: SAO_PAULO },
      service: { cfop: '6353', startUf: 'SP', startCityIbge: SAO_PAULO, endUf: 'GO', endCityIbge: GOIANIA } });
    const result = await calculateOk(input, transportDeps(transportRepository([internalRule('SP', 180_000)])));
    expect(result.icms.pICMS_ppm).toBe(catalogRate('nacional.icms.interestadual.7.sp-go'));
    expect(result.icms.ruleVersionIds).toEqual(['nacional.icms.interestadual.7.sp-go@v1']);
  });

  it('prestação GO→SP sem a regra da Resolução 22/1989 no catálogo → recusa dizendo a fonte que falta', async () => {
    const input = transportInput({ service: { cfop: '6353', endUf: 'SP', endCityIbge: SAO_PAULO } });
    const gaps = await gapsOf(input, transportDeps(repositoryWithoutInterstate([GO_INTERNA])));
    const icms = gaps.find((gap) => gap.taxKind === 'icms');
    expect(icms?.code).toBe('TAX_RULE_NOT_FOUND');
    expect(icms?.message).toContain('interestadual de ICMS de GO para SP');
    expect(icms?.message).toContain('Resolução do Senado 22/1989');
  });

  it('local da prestação é a UF de início mesmo com tomador em outra UF (LC 87, art. 11, II, "a")', async () => {
    const input = transportInput({ service: { taker: { uf: 'SP', icmsContributor: false } } });
    const result = await calculateOk(input, transportDeps(transportRepository([GO_INTERNA])));
    expect(result.icms).toMatchObject({ ufDue: 'GO', scope: 'interna', pICMS_ppm: 170_000 });
  });

  it('regra nacional nunca vale para prestação interna: sem alíquota interna da empresa → recusa pedindo o cadastro', async () => {
    const gaps = await gapsOf(transportInput(), transportDeps(transportRepository()));
    expect(gaps.find((gap) => gap.taxKind === 'icms')?.message).toContain('Cadastre a alíquota interna de ICMS de GO');
  });

  it('Simples Nacional → grupo ICMSSN sem destaque (e IBS/CBS não se aplica no período da regra)', async () => {
    const input = transportInput({ establishment: { profile: transportProfile({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' }) } });
    const result = await calculateOk(input, transportDeps(transportRepository()));
    expect(result.icms).toMatchObject({ group: 'ICMSSN', vICMS_cents: 0, pICMS_ppm: null });
    expect(result.icms.xml).toEqual({ ICMSSN: { CST: '90', indSN: '1' } });
    expect(result.pisCofins).toEqual([]);
    expect(result.ibsCbs.parts[0]!.xml).toBeNull();
    expect(result.warnings.join(' ')).toMatch(/não se aplica/u);
    expect(result.totals.vTotDFe_cents).toBe(100_000);
  });

  it('isenção pela regra da empresa → ICMS45 com vICMS 0', async () => {
    const input = transportInput({ operation: transportOperation({ icms: { cst: '40' } }) });
    const result = await calculateOk(input, transportDeps(transportRepository()));
    expect(result.icms).toMatchObject({ group: 'ICMS45', cst: '40', vICMS_cents: 0 });
    expect(result.icms.xml).toEqual({ ICMS45: { CST: '40' } });
  });

  it('redução de base de 333300 ppm → pRedBC e vBC reduzida, empate pela NBR 5891', async () => {
    // 15.000 × (1 − 0,3333) = 10.000,5 → par mais próximo (NBR 5891) = 10.000; arredondamento "meio para cima" daria 10.001.
    const input = transportInput({ service: { serviceValueCents: 15_000 }, operation: transportOperation({ icms: { cst: '20', baseReductionPpm: 333_300 } }) });
    const result = await calculateOk(input, transportDeps(transportRepository([GO_INTERNA])));
    expect(reduceBase(15_000, 333_300)).toBe(10_000);
    expect(result.icms).toMatchObject({ group: 'ICMS20', pRedBC_ppm: 333_300, vBC_cents: 10_000, vICMS_cents: taxOf(10_000, 170_000) });
    expect(result.icms.xml).toEqual({ ICMS20: { CST: '20', pRedBC_ppm: 333_300, vBC_cents: 10_000, pICMS_ppm: 170_000, vICMS_cents: 1_700 } });
  });

  it('CST 20 sem redução e CST 00 com redução recusam', async () => {
    const deps = transportDeps(transportRepository([GO_INTERNA]));
    expect((await gapsOf(transportInput({ operation: transportOperation({ icms: { cst: '20' } }) }), deps))[0]!.message).toContain('pRedBC');
    expect((await gapsOf(transportInput({ operation: transportOperation({ icms: { cst: '00', baseReductionPpm: 100_000 } }) }), deps))[0]!.message).toContain('CST 20');
  });

  it('prestação começando fora da UF do emitente → ICMSOutraUF só com regra da empresa para a UF de início', async () => {
    const input = transportInput({ service: { startUf: 'SP', startCityIbge: SAO_PAULO, endUf: 'SP', endCityIbge: CAMPINAS } });
    const gaps = await gapsOf(input, transportDeps(transportRepository([GO_INTERNA])));
    expect(gaps.find((gap) => gap.taxKind === 'icms')?.message).toContain('ICMS devido a SP');
    const result = await calculateOk(input, transportDeps(transportRepository([GO_INTERNA, internalRule('SP', 120_000)])));
    expect(result.icms).toMatchObject({ group: 'ICMSOutraUF', cst: '90', ufDue: 'SP' });
    expect(result.icms.xml).toEqual({ ICMSOutraUF: { CST: '90', vBCOutraUF_cents: 100_000, pICMSOutraUF_ppm: 120_000, vICMSOutraUF_cents: 12_000 } });
  });

  it('CST 60: ICMS-ST do transporte só com regra da empresa; o tomador retém (líquido esperado menor)', async () => {
    const input = transportInput({ operation: transportOperation({ icms: { cst: '60' } }) });
    expect((await gapsOf(input, transportDeps(transportRepository([GO_INTERNA])))).find((gap) => gap.taxKind === 'icms_st')?.message).toContain('ICMS-ST do transporte');
    const st: [string, Record<string, unknown>] = ['empresa.icms-st.transporte.go.SINTETICO', { taxKind: 'icms_st', match: { ufOrigin: 'GO' }, ratePpm: 170_000 }];
    const result = await calculateOk(input, transportDeps(transportRepository([GO_INTERNA, st])));
    expect(result.icms.xml).toEqual({ ICMS60: { CST: '60', vBCSTRet_cents: 100_000, vICMSSTRet_cents: 17_000, pICMSSTRet_ppm: 170_000 } });
    expect(result.totals).toMatchObject({ withheldCents: 17_000, expectedNetCents: result.totals.vTotDFe_cents - 17_000 });
    expect(result.pisCofins[0]!.baseCents).toBe(100_000);
    expect(result.warnings.join(' ')).toContain('ICMS-ST pago antes');
  });

  it('interestadual para tomador não contribuinte → recusa (partilha ICMSUFFim não calculada)', async () => {
    const input = transportInput({ service: { cfop: '6353', endUf: 'DF', endCityIbge: BRASILIA, taker: { uf: 'DF', icmsContributor: false } } });
    const gaps = await gapsOf(input, transportDeps(transportRepository([GO_INTERNA])));
    expect(gaps.find((gap) => gap.taxKind === 'icms_difal')?.message).toContain('ICMSUFFim');
  });

  it('mesmo município não é fato gerador do ICMS (LC 87, art. 12, V) e fim no exterior recusa', async () => {
    const deps = transportDeps(transportRepository([GO_INTERNA]));
    expect((await gapsOf(transportInput({ service: { endCityIbge: GOIANIA } }), deps))[0]!.message).toContain('art. 12, V');
    expect((await gapsOf(transportInput({ service: { endUf: 'EX', endCityIbge: '9999999', cfop: '7358' } }), deps))[0]!.message).toContain('exterior');
  });

  it('alíquota com mais de 2 casas não cabe no leiaute do CT-e → recusa', async () => {
    const gaps = await gapsOf(transportInput(), transportDeps(transportRepository([internalRule('GO', 170_050)])));
    expect(gaps[0]!.message).toContain('2 casas');
  });

  it('insumo malformado → TransportTaxInputError (400)', async () => {
    await expect(calculateTransportTaxes(transportInput({ service: { serviceValueCents: 0 } }), transportDeps(transportRepository()))).rejects.toBeInstanceOf(TransportTaxInputError);
    await expect(calculateTransportTaxes(transportInput({ factDate: '10/12/2026' }), transportDeps(transportRepository()))).rejects.toThrow(/AAAA-MM-DD/u);
  });
});

describe('F4-M2: IBS/CBS do CT-e', () => {
  it('IBS/CBS 2026 do CT-e com cClassTrib da regra: CBS 9000 ppm e IBS UF 1000 ppm (LC 214 arts. 343 e 346)', async () => {
    const result = await calculateOk(transportInput(), transportDeps(transportRepository([GO_INTERNA])));
    expect(CBS_2026()).toBe(9_000);
    expect(IBS_UF_2026()).toBe(1_000);
    const icms = taxOf(100_000, 170_000);
    const pis = taxOf(100_000 - icms, PIS());
    const cofins = taxOf(100_000 - icms, COFINS());
    const base = 100_000 - icms - pis - cofins;
    const part = result.ibsCbs.parts[0]!;
    expect(part).toMatchObject({ partId: 'prestacao', cst: '000', cclasstrib: '000001', baseCents: base });
    expect(part.place).toMatchObject({ uf: 'GO', cityIbge: ANAPOLIS });
    const cbs = part.lines.find((line) => line.taxKind === 'cbs')!;
    const ibsUf = part.lines.find((line) => line.taxKind === 'ibs_uf')!;
    expect(cbs).toMatchObject({ ratePpm: CBS_2026(), amountCents: taxOf(base, CBS_2026()), informative: true, ruleId: 'nacional.cbs.ano-teste-2026' });
    expect(cbs.source.article).toContain('346');
    expect(ibsUf).toMatchObject({ ratePpm: IBS_UF_2026(), amountCents: taxOf(base, IBS_UF_2026()), informative: true });
    expect(ibsUf.source.article).toContain('343');
    expect(part.xml).toEqual({
      CST: '000', cClassTrib: '000001',
      gIBSCBS: {
        vBC_cents: base,
        gIBSUF: { pIBSUF_ppm: IBS_UF_2026(), vIBSUF_cents: taxOf(base, IBS_UF_2026()) },
        gIBSMun: { pIBSMun_ppm: 0, vIBSMun_cents: 0 },
        vIBS_cents: taxOf(base, IBS_UF_2026()),
        gCBS: { pCBS_ppm: CBS_2026(), vCBS_cents: taxOf(base, CBS_2026()) },
      },
    });
    // Ano-teste: destaque sem recolhimento → vTotDFe = vTPrest (NT CT-e 2025.001 §7, regra 02, pela etiqueta da regra).
    expect(result.totals.vTotDFe_cents).toBe(100_000);
    expect(result.ibsCbs.totals).toMatchObject({ chargedCents: 0, informativeCents: taxOf(base, CBS_2026()) + taxOf(base, IBS_UF_2026()) });
  });

  it('2027: sem PIS e COFINS, CBS e IBS cobrados; a base do ICMS depende da regra do estado (R27-B1)', async () => {
    const input = transportInput({ factDate: '2027-03-05', operation: transportOperation({ pisCofins: { cst: null } }) });
    const semRegra = await gapsOf(input, transportDeps(transportRepository([GO_INTERNA])));
    expect(semRegra.map((gap) => [gap.code, gap.taxKind])).toEqual([['TAX_RULE_NOT_FOUND', 'icms']]);
    expect(semRegra[0]!.message).toContain('base do ICMS em GO');
    const base = (tag: string): Parameters<typeof transportRepository>[0][number] => ['empresa.icms.base-com-cbs-ibs.SINTETICO',
      { taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'GO' }, ratePpm: null, scenarios: [tag], notes: 'Escolha SINTETICO: orientação do contador para o estado' }];
    expect((await gapsOf(input, transportDeps(transportRepository([GO_INTERNA, base('efeito:cbs-ibs-na-base-do-icms')])))).map((gap) => gap.code)).toEqual(['TAX_CALCULATION_UNSUPPORTED']);
    const result = await calculateTransportTaxes(input, transportDeps(transportRepository([GO_INTERNA, base('efeito:cbs-ibs-fora-da-base-do-icms')])));
    if (!result.ok) throw new Error(JSON.stringify(result.gaps));
    expect(result.pisCofins).toEqual([]);
    expect(result.engineVersion).toBe('fiscal-engine:v2');
    const icms = result.items[0]!.taxes.find((tax) => tax.taxKind === 'icms')!.amountCents;
    expect(result.ibsCbs.totals.baseCents).toBe(result.totals.vTPrest_cents - icms);
    expect(result.totals.vTotDFe_cents).toBe(result.totals.vTPrest_cents + result.ibsCbs.totals.chargedCents);
    expect(result.ibsCbs.totals.chargedCents).toBeGreaterThan(0);
  });

  it('2027, Simples e MEI: sem CBS e IBS a cobrar, a conta usa as regras novas e diz isso na versão do motor; o Simples por fora recusa', async () => {
    const calcular = (patch: Parameters<typeof transportProfile>[0], factDate = '2027-03-05') => calculateTransportTaxes(transportInput({ factDate, establishment: { profile: transportProfile({ pisCofinsRegime: 'simples', ibsCbsRegime: 'simples', ...patch }) },
      operation: transportOperation({ icms: { cst: null, csosn: '102' }, pisCofins: { cst: null } }) }), transportDeps(transportRepository([GO_INTERNA])));
    for (const patch of [{ regime: 'simples_nacional', crt: '1' }, { regime: 'mei', crt: '4' }] as const) {
      const result = await calcular(patch);
      if (!result.ok) throw new Error(JSON.stringify(result.gaps));
      expect(result.ibsCbs.totals.chargedCents).toBe(0);
      expect(result.engineVersion, patch.regime).toBe('fiscal-engine:v2');
    }
    const porFora = await calcular({ regime: 'simples_nacional', crt: '1', ibsCbsRegime: 'simples_hibrido' });
    expect(porFora.ok ? [] : porFora.gaps.map((gap) => gap.message).join(' ')).toMatch(/por fora da guia única/u);
  });

  it('2027: empresa imune ou isenta com classificação que cobra CBS e IBS recusa', async () => {
    const input = transportInput({ factDate: '2027-03-05', establishment: { profile: transportProfile({ regime: 'imune_isenta' }) }, operation: transportOperation({ icms: { cst: '40' }, pisCofins: { cst: null } }) });
    expect((await gapsOf(input, transportDeps(transportRepository([GO_INTERNA])))).map((gap) => gap.message).join(' ')).toMatch(/imune ou isenta/u);
  });

  it('IBS/CBS com fato gerador em 2028 → CBS pendente de fonte', async () => {
    const input = transportInput({ factDate: '2028-01-05' });
    const gaps = await gapsOf(input, transportDeps(transportRepository([GO_INTERNA])));
    const pending = gaps.find((gap) => gap.code === 'TAX_RULE_PENDING_OFFICIAL_SOURCE');
    expect(pending?.taxKind).toBe('cbs');
    expect(pending?.ruleIds).toEqual(['nacional.cbs.referencia-desde-2028@v1']);
    expect(pending?.message).toContain('aguarda a fonte oficial');
  });

  it('cClassTrib que a tabela oficial não aceita no CT-e OS (ind_cte_os = 0) → recusa', async () => {
    const input = transportInput({ documentType: 'cteos', service: { kind: 'pessoas_valores', osService: 'transporte_pessoas' },
      operation: transportOperation({ ibsCbs: { cstIbsCbs: '200', cclasstrib: '200001' } }) });
    const gaps = await gapsOf(input, transportDeps(transportRepository([GO_INTERNA])));
    expect(gaps.find((gap) => gap.message.includes('ind_cte_os'))).toBeDefined();
  });

  it('sem cClassTrib na regra de operação → recusa pedindo o cadastro', async () => {
    const input = transportInput({ operation: transportOperation({ ibsCbs: { cstIbsCbs: null, cclasstrib: null } }) });
    const gaps = await gapsOf(input, transportDeps(transportRepository([GO_INTERNA])));
    expect(gaps.find((gap) => gap.code === 'TAX_SETUP_MISSING')?.message).toContain('cClassTrib');
  });

  it('CT-e Simplificado: IBS/CBS por entrega (det/IBSCBS), base rateada com soma exata e total IBSCBSTot', async () => {
    const input = transportInput({ documentType: 'cte_simplificado', service: { kind: 'carga_simplificado', serviceValueCents: 90_001,
      deliveries: [{ deliveryId: '1', valueCents: 60_000, endCityIbge: ANAPOLIS }, { deliveryId: '2', valueCents: 30_001, endCityIbge: ANAPOLIS }] } });
    const result = await calculateOk(input, transportDeps(transportRepository([GO_INTERNA])));
    const icms = taxOf(90_001, 170_000);
    const totalExcluded = icms + taxOf(90_001 - icms, PIS()) + taxOf(90_001 - icms, COFINS());
    const [first, second] = result.ibsCbs.parts;
    expect(first!.baseCents + second!.baseCents).toBe(90_001 - totalExcluded);
    expect(result.items.map((item) => item.itemId)).toEqual(['prestacao', 'entrega:1', 'entrega:2']);
    const cbs = (part: typeof first) => part!.lines.find((line) => line.taxKind === 'cbs')!.amountCents;
    expect(result.ibsCbs.totalsXml).toMatchObject({ vBCIBSCBS_cents: 90_001 - totalExcluded, gCBS: { vCBS_cents: cbs(first) + cbs(second) } });
  });

  it('recalcular com o knownAt antigo devolve o mesmo valor (regra corrigida depois não muda o passado)', async () => {
    const repository = transportRepository([
      ['empresa.icms.interna.go.SINTETICO', { match: { ufOrigin: 'GO', ufDestination: 'GO' }, ratePpm: 170_000 }, new Date('2026-12-01T00:00:00.000Z')],
      ['empresa.icms.interna.go.SINTETICO', { match: { ufOrigin: 'GO', ufDestination: 'GO' }, ratePpm: 190_000 }, new Date('2026-12-15T00:00:00.000Z')],
    ]);
    const deps = transportDeps(repository);
    const old = await calculateOk(transportInput({ knownAt: KNOWN_AT }), deps);
    const fresh = await calculateOk(transportInput({ knownAt: new Date('2026-12-20T00:00:00.000Z') }), deps);
    const again = await calculateOk(transportInput({ knownAt: KNOWN_AT }), deps);
    expect(old.icms.pICMS_ppm).toBe(170_000);
    expect(fresh.icms.pICMS_ppm).toBe(190_000);
    expect(again).toEqual(old);
    expect(fresh.icms.ruleVersionIds).toEqual(['empresa.icms.interna.go.SINTETICO@v2']);
  });
});
