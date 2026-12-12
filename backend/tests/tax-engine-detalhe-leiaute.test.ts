import { describe, expect, it } from 'vitest';

import { dz23TaxLineDetailOf } from '../api/src/fiscal/issuance/tax-composer.js';
import {
  calculate,
  engine,
  input,
  internalIcms,
  lineOf,
  nationalRule,
  operation,
  profile,
  ruleRepository,
} from './helpers/tax-engine-fixtures.js';

/*
 * Item 4 (F4, tradutor): o motor passa a guardar na linha os componentes do leiaute que a base e a alíquota sozinhas não
 * mostram — sem eles o tradutor recusava notas comuns. Só quando o caso tem (as linhas comuns não mudam):
 *  - ICMS CST 20/70: o percentual de redução da base usado (pRedBC), venha da regra de operação ou da regra do ICMS (ONB-T12);
 *  - DIFAL: a alíquota interestadual usada (pICMSInter), inclusive no Simples, que não tem linha de ICMS próprio (ONB-T17);
 *  - ICMS-ST: MVA e redução da base da ST da regra da UF de destino (ONB-T11).
 * Dados SINTETICOS (configuração da empresa de teste; a interestadual é a regra nacional real da RSF 22/1989).
 */
const BA_CONSUMER = { kind: 'pf' as const, uf: 'BA', cityIbge: '2927408', icmsTaxpayer: '9' as const, finalConsumer: true };
const RJ = { uf: 'RJ', cityIbge: '3304557' };
const difalRule = (uf: string, ratePpm: number): [string, Record<string, unknown>] =>
  [`empresa.difal.${uf.toLowerCase()}.SINTETICO`, { taxKind: 'icms_difal', match: { ufDestination: uf }, ratePpm }];
const stRule = (uf: string, overrides: Record<string, unknown> = {}): [string, Record<string, unknown>] =>
  [`empresa.icms-st.${uf.toLowerCase()}.SINTETICO`, { taxKind: 'icms_st', match: { ufDestination: uf }, mvaPpm: 400000, ratePpm: 180000, ...overrides }];

describe('detalhe do leiaute nas linhas do motor', () => {
  it('CST 20 com a redução vinda da regra do ICMS: a linha guarda o pRedBC usado', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000, { baseReductionPpm: 333300 })]));
    const result = await calculate(input({ operation: operation({ icms: { cst: '20' } }) }), deps);
    expect(lineOf(result, 'icms')).toMatchObject({ baseCents: 66670, amountCents: 12001, detail: { baseReductionPpm: 333300 } });
  });

  it('CST 20 com a redução da regra de operação: a linha guarda o mesmo pRedBC', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]));
    const result = await calculate(input({ operation: operation({ icms: { cst: '20', baseReductionPpm: 333300 } }) }), deps);
    expect(lineOf(result, 'icms')!.detail).toEqual({ baseReductionPpm: 333300 });
  });

  it('CST 00: a linha não ganha detalhe (o hash das notas comuns não muda)', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]));
    const result = await calculate(input({ operation: operation({ icms: { cst: '00' } }) }), deps);
    expect(lineOf(result, 'icms')).not.toHaveProperty('detail');
  });

  it('DIFAL no Simples (CSOSN 102): a linha da DIFAL guarda a alíquota interestadual', async () => {
    const simples = profile({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' });
    const seven = nationalRule('nacional.icms.interestadual.7.sp-ba').ratePpm!;
    const result = await calculate(input({ emitter: { profile: simples }, recipient: BA_CONSUMER, operation: operation({ icms: { cst: null, csosn: '102' } }) }),
      engine(ruleRepository([difalRule('BA', 205000)])));
    expect(lineOf(result, 'icms_difal')).toMatchObject({ ratePpm: 205000 - seven, detail: { interstateRatePpm: seven } });
  });

  it('ICMS-ST (CST 10): a linha da ST guarda a MVA; com redução da ST, também a redução', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000), stRule('RJ', { baseReductionPpm: 100000 })]));
    const result = await calculate(input({ recipient: RJ, operation: operation({ icms: { cst: '10' } }) }), deps);
    expect(lineOf(result, 'icms_st')!.detail).toEqual({ mvaPpm: 400000, stBaseReductionPpm: 100000 });
  });
});

describe('detalhe da linha no documento do DZ23 (compositor da C5)', () => {
  it('cada componente vai com o nome do documento; ausente não aparece', () => {
    expect(dz23TaxLineDetailOf({ baseReductionPpm: 333300 })).toEqual({ reducaoBasePpm: 333300 });
    expect(dz23TaxLineDetailOf({ interstateRatePpm: 70000 })).toEqual({ aliquotaInterestadualPpm: 70000 });
    expect(dz23TaxLineDetailOf({ mvaPpm: 400000, stBaseReductionPpm: 100000 })).toEqual({ mvaPpm: 400000, reducaoBaseStPpm: 100000 });
    expect(dz23TaxLineDetailOf({ nominalRatePpm: 9000, rateReductionPpm: 600000 })).toEqual({ aliquotaCheiaPpm: 9000, reducaoAliquotaPpm: 600000 });
  });
});
