import { describe, expect, it } from 'vitest';

import { applyMva, difalAmount, difalApplies, icmsSt } from '../api/src/fiscal/tax-engine/index.js';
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
 * F4-C3: ICMS-ST com MVA (LC 87/1996, art. 8º, II e § 5º), DIFAL a consumidor final não contribuinte (LC 87/1996 com a
 * redação da LC 190/2022, arts. 4º, § 2º, II e 13, X, § 3º) e FCP. MVA, alíquota interna do destino, DIFAL e FCP são
 * configuração SINTETICO da empresa de teste (nunca lei); a interestadual vem da regra nacional real (RSF 22/1989).
 */

const RJ = { uf: 'RJ', cityIbge: '3304557' };
const BA_CONSUMER = { kind: 'pf' as const, uf: 'BA', cityIbge: '2927408', icmsTaxpayer: '9' as const, finalConsumer: true };
const stRule = (uf: string, overrides: Record<string, unknown> = {}): [string, Record<string, unknown>] =>
  [`empresa.icms-st.${uf.toLowerCase()}.SINTETICO`, { taxKind: 'icms_st', match: { ufDestination: uf }, mvaPpm: 400000, ratePpm: 180000, ...overrides }];
const difalRule = (uf: string, ratePpm: number): [string, Record<string, unknown>] =>
  [`empresa.difal.${uf.toLowerCase()}.SINTETICO`, { taxKind: 'icms_difal', match: { ufDestination: uf }, ratePpm }];
const fcpRule = (uf: string, ratePpm: number): [string, Record<string, unknown>] =>
  [`empresa.fcp.${uf.toLowerCase()}.SINTETICO`, { taxKind: 'fcp', match: { ufDestination: uf }, ratePpm }];

describe('F4-C3: ICMS-ST', () => {
  it('base com MVA pela NBR 5891 e ST = interna do destino − próprio (nunca negativo)', () => {
    expect(applyMva(100000, 400000)).toBe(140000);
    expect(applyMva(1250, 500000)).toBe(1875);
    expect(applyMva(1, 500000)).toBe(2); // 1,5 → par (2)
    expect(icmsSt({ baseBeforeMvaCents: 100000, mvaPpm: 400000, baseReductionPpm: 0, ratePpm: 180000, ownIcmsCents: 12000 }))
      .toEqual({ baseCents: 140000, amountCents: 13200 });
    expect(icmsSt({ baseBeforeMvaCents: 100000, mvaPpm: 0, baseReductionPpm: 500000, ratePpm: 100000, ownIcmsCents: 90000 }))
      .toEqual({ baseCents: 50000, amountCents: 0 });
  });

  it('ST com MVA de 40 % e interna de 18 %/interestadual de 12 %', async () => {
    const interstate = nationalRule('nacional.icms.interestadual.geral').ratePpm!;
    expect(interstate).toBe(120000); // a interestadual de 12% sai do catálogo (RSF 22/1989, art. 1º)
    const deps = engine(ruleRepository([stRule('RJ')]));
    const result = await calculate(input({ recipient: RJ, operation: operation({ icms: { cst: '10' } }) }), deps);
    expect(lineOf(result, 'icms')).toMatchObject({ cst: '10', baseCents: 100000, ratePpm: interstate, amountCents: 12000 });
    expect(lineOf(result, 'icms_st')).toMatchObject({ cst: '10', baseCents: 140000, ratePpm: 180000, amountCents: 13200 });
    expect(result.totals.documentCents).toBe(113200);
    expect(result.rules).toEqual(expect.arrayContaining([{ id: 'nacional.icms.interestadual.geral', version: 1 }, { id: 'empresa.icms-st.rj.SINTETICO', version: 1 }]));
  });

  it('CST 70: própria e ST com redução', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000), stRule('SP', { baseReductionPpm: 333300 })]));
    const result = await calculate(input({ operation: operation({ icms: { cst: '70', baseReductionPpm: 333300 } }) }), deps);
    // própria: base 66670, ICMS 12001; ST: 140000 reduzida = 140000 − 46662 = 93338 × 18% = 16800,84 → 16801 − 12001 = 4800
    expect(lineOf(result, 'icms')).toMatchObject({ baseCents: 66670, amountCents: 12001 });
    expect(lineOf(result, 'icms_st')).toMatchObject({ baseCents: 93338, amountCents: 4800 });
  });

  it('sem regra de ST, ou regra sem MVA → lacuna com o que cadastrar', async () => {
    expect(await gapsOf(input({ recipient: RJ, operation: operation({ icms: { cst: '10' } }) }), engine(ruleRepository([]))))
      .toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_FOUND', taxKind: 'icms_st', message: expect.stringContaining('MVA') })]);
    expect(await gapsOf(input({ recipient: RJ, operation: operation({ icms: { cst: '10' } }) }), engine(ruleRepository([stRule('RJ', { mvaPpm: null })]))))
      .toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_APPLICABLE', taxKind: 'icms_st' })]);
  });

  it('FCP sobre a ST ainda não calculado → recusa clara', async () => {
    const gaps = await gapsOf(input({ recipient: RJ, operation: operation({ icms: { cst: '10' } }) }), engine(ruleRepository([stRule('RJ'), fcpRule('RJ', 20000)])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED', taxKind: 'fcp', message: expect.stringContaining('FCP sobre a ST') })]);
  });

  it('Simples CSOSN 201: crédito informado e ST deduzindo o próprio da alíquota interna', async () => {
    const simples = profile({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' });
    const deps = engine(ruleRepository([internalIcms('SP', 180000), stRule('SP')]));
    const result = await calculate(input({ emitter: { profile: simples }, operation: operation({ icms: { cst: null, csosn: '201', ratePpm: 25600 } }) }), deps);
    expect(lineOf(result, 'icms')).toMatchObject({ cst: '201', amountCents: 2560, informative: true });
    expect(lineOf(result, 'icms_st')).toMatchObject({ cst: '201', baseCents: 140000, amountCents: 7200 });
    expect(result.totals.documentCents).toBe(107200);
  });

  it('Simples CSOSN 202 sem regra interna → lacuna (o próprio a deduzir precisa de alíquota)', async () => {
    const simples = profile({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' });
    const gaps = await gapsOf(input({ emitter: { profile: simples }, operation: operation({ icms: { cst: null, csosn: '202' } }) }), engine(ruleRepository([stRule('SP')])));
    expect(gaps).toEqual([expect.objectContaining({ taxKind: 'icms', message: expect.stringContaining('alíquota interna') })]);
  });
});

describe('F4-C3: DIFAL e FCP', () => {
  it('difalApplies: só interestadual a não contribuinte consumidor final', () => {
    expect(difalApplies({ ufOrigin: 'SP', ufDestination: 'BA', icmsTaxpayer: '9', finalConsumer: true })).toBe(true);
    expect(difalApplies({ ufOrigin: 'SP', ufDestination: 'BA', icmsTaxpayer: '1', finalConsumer: true })).toBe(false);
    expect(difalApplies({ ufOrigin: 'SP', ufDestination: 'BA', icmsTaxpayer: '2', finalConsumer: true })).toBe(false);
    expect(difalApplies({ ufOrigin: 'SP', ufDestination: 'SP', icmsTaxpayer: '9', finalConsumer: true })).toBe(false);
    expect(difalApplies({ ufOrigin: 'SP', ufDestination: 'EX', icmsTaxpayer: '9', finalConsumer: true })).toBe(false);
    expect(difalAmount(100000, 70000, 120000)).toEqual({ ratePpm: 0, amountCents: 0 });
  });

  it('DIFAL para não contribuinte de outra UF com FCP', async () => {
    const seven = nationalRule('nacional.icms.interestadual.7.sp-ba').ratePpm!;
    const deps = engine(ruleRepository([difalRule('BA', 205000), fcpRule('BA', 20000)]));
    const result = await calculate(input({ recipient: BA_CONSUMER }), deps);
    expect(lineOf(result, 'icms')).toMatchObject({ ratePpm: seven, amountCents: 100000 * seven / 1_000_000 });
    expect(lineOf(result, 'icms_difal')).toMatchObject({ baseCents: 100000, ratePpm: 205000 - seven, amountCents: 100000 * (205000 - seven) / 1_000_000 });
    expect(lineOf(result, 'fcp')).toMatchObject({ baseCents: 100000, ratePpm: 20000, amountCents: 2000 });
    // DIFAL e FCP são do remetente, por dentro: não somam no total da nota.
    expect(result.totals.documentCents).toBe(100000);
    expect(result.rules).toEqual(expect.arrayContaining([{ id: 'empresa.difal.ba.SINTETICO', version: 1 }, { id: 'nacional.icms.interestadual.7.sp-ba', version: 1 }]));
  });

  it('sem FCP da UF de destino, sem linha de FCP', async () => {
    const result = await calculate(input({ recipient: BA_CONSUMER }), engine(ruleRepository([difalRule('BA', 205000)])));
    expect(lineOf(result, 'fcp')).toBeUndefined();
    expect(lineOf(result, 'icms_difal')).toBeDefined();
  });

  it('sem regra da empresa para o destino: DIFAL recusa com pendente_fonte (forma da base e interna da UF sem ato capturado)', async () => {
    const gaps = await gapsOf(input({ recipient: BA_CONSUMER }), engine(ruleRepository([])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_RULE_PENDING_OFFICIAL_SOURCE', taxKind: 'icms_difal',
      ruleIds: ['nacional.icms-difal.nao-contribuinte@v1'] })]);
  });

  it('sem catálogo nacional nem regra da empresa: lacuna diz o que cadastrar', async () => {
    const gaps = await gapsOf(input({ recipient: BA_CONSUMER, operation: operation({ pisCofins: { cst: '07' } }) }),
      engine(ruleRepository([['empresa.icms.sp-ba.SINTETICO', { taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'BA' }, ratePpm: 70000 }]], { national: false })));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_FOUND', taxKind: 'icms_difal', message: expect.stringContaining('alíquota interna de BA para a DIFAL') })]);
  });

  it('contribuinte (1) ou isento de inscrição (2) não tem DIFAL na nota', async () => {
    const deps = engine(ruleRepository([difalRule('BA', 205000)]));
    for (const icmsTaxpayer of ['1', '2'] as const) {
      const result = await calculate(input({ recipient: { ...BA_CONSUMER, kind: 'pj', icmsTaxpayer } }), deps);
      expect(lineOf(result, 'icms_difal')).toBeUndefined();
    }
  });

  it('redução de base com DIFAL ainda não calculada → recusa', async () => {
    const gaps = await gapsOf(input({ recipient: BA_CONSUMER, operation: operation({ icms: { cst: '20', baseReductionPpm: 100000 } }) }),
      engine(ruleRepository([difalRule('BA', 205000)])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED', taxKind: 'icms_difal' })]);
  });

  it('Simples (CSOSN 102) também calcula a DIFAL quando o contador cadastrou a regra', async () => {
    const simples = profile({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' });
    const seven = nationalRule('nacional.icms.interestadual.7.sp-ba').ratePpm!;
    const result = await calculate(input({ emitter: { profile: simples }, recipient: BA_CONSUMER, operation: operation({ icms: { cst: null, csosn: '102' } }) }),
      engine(ruleRepository([difalRule('BA', 205000)])));
    expect(lineOf(result, 'icms')).toBeUndefined();
    expect(lineOf(result, 'icms_difal')).toMatchObject({ amountCents: 100000 * (205000 - seven) / 1_000_000 });
  });

  it('IPI entra na base do ICMS e da DIFAL para o consumidor final', async () => {
    const deps = engine(ruleRepository([difalRule('BA', 205000)]));
    const result = await calculate(input({ recipient: BA_CONSUMER, operation: operation({ ipi: { cst: '50', useTipi: true } }) }), deps);
    // TIPI SINTETICO do NCM_A: 10% → IPI 10000; base do ICMS = 110000.
    expect(lineOf(result, 'ipi')).toMatchObject({ amountCents: 10000 });
    expect(lineOf(result, 'icms')).toMatchObject({ baseCents: 110000 });
    expect(lineOf(result, 'icms_difal')).toMatchObject({ baseCents: 110000 });
  });
});
