import { describe, expect, it } from 'vitest';

import {
  calculate,
  engine,
  gapsOf,
  input,
  internalIcms,
  item,
  lineOf,
  nationalRule,
  NCM_OLD,
  operation,
  profile,
  referenceRows,
  ruleRepository,
} from './helpers/tax-engine-fixtures.js';

/*
 * F4-C3: ICMS próprio, redução, alíquota interna × interestadual, Simples (CSOSN), CST suportados e códigos pela data do
 * fato. Alíquota interna = configuração SINTETICO da empresa de teste (nunca lei); interestadual = regra nacional real
 * (Resolução do Senado 22/1989) lida do nacionais.json.
 */

describe('F4-C3: ICMS próprio', () => {
  it('ICMS 18 % com redução de 33,33 % em base de R$ 1.000,00 → base 666,70 e ICMS 120,01', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]));
    const result = await calculate(input({ operation: operation({ icms: { cst: '20', baseReductionPpm: 333300 } }) }), deps);
    expect(lineOf(result, 'icms')).toMatchObject({ cst: '20', baseCents: 66670, ratePpm: 180000, amountCents: 12001, informative: false, withheld: false });
    expect(result.items[0]!.cfop).toBe('5102');
    expect(result.totals.icms).toEqual({ baseCents: 66670, amountCents: 12001 });
    expect(result.rules).toContainEqual({ id: 'empresa.icms.interna.sp.SINTETICO', version: 1 });
  });

  it('redução pela regra do ICMS (CST 20) quando a regra de operação não traz', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000, { baseReductionPpm: 333300 })]));
    const result = await calculate(input({ operation: operation({ icms: { cst: '20' } }) }), deps);
    expect(lineOf(result, 'icms')).toMatchObject({ baseCents: 66670, amountCents: 12001 });
  });

  it('alíquota interna da regra de operação (C2) vence a busca de regra', async () => {
    const deps = engine(ruleRepository([]));
    const result = await calculate(input({ operation: operation({ icms: { cst: '00', ratePpm: 170000 } }) }), deps);
    expect(lineOf(result, 'icms')).toMatchObject({ baseCents: 100000, ratePpm: 170000, amountCents: 17000, ruleId: `operacao:${operation().id}`, ruleVersion: 1 });
    expect(result.rules).toContainEqual({ id: `operacao:${operation().id}`, version: 1 });
    expect(result.rules.filter((rule) => rule.id.includes('icms'))).toEqual([]);
  });

  it('sem regra de alíquota interna → erro diz qual regra cadastrar', async () => {
    const gaps = await gapsOf(input(), engine(ruleRepository([])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_APPLICABLE', itemId: 'item-1', taxKind: 'icms',
      message: expect.stringContaining('Cadastre a alíquota interna de ICMS de SP') })]);
    // Sem nenhuma regra (nem o catálogo nacional): a mesma orientação.
    const none = await gapsOf(input({ operation: operation({ pisCofins: { cst: '07' } }) }), engine(ruleRepository([], { national: false })));
    expect(none).toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_FOUND', message: expect.stringContaining('Cadastre a alíquota interna de ICMS de SP') })]);
  });

  it('interestadual usa a Resolução do Senado 22/1989 do catálogo: 12% geral e 7% do Sudeste para o Nordeste', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]));
    const geral = nationalRule('nacional.icms.interestadual.geral').ratePpm!;
    const sete = nationalRule('nacional.icms.interestadual.7.sp-ba').ratePpm!;
    const rj = await calculate(input({ recipient: { uf: 'RJ', cityIbge: '3304557' } }), deps);
    expect(rj.items[0]!.cfop).toBe('6102');
    expect(lineOf(rj, 'icms')).toMatchObject({ ratePpm: geral, amountCents: 100000 * geral / 1_000_000, ruleId: 'nacional.icms.interestadual.geral' });
    const ba = await calculate(input({ recipient: { uf: 'BA', cityIbge: '2927408' } }), deps);
    expect(lineOf(ba, 'icms')).toMatchObject({ ratePpm: sete, amountCents: 100000 * sete / 1_000_000, ruleId: 'nacional.icms.interestadual.7.sp-ba' });
  });

  it('regra da empresa sem UF de destino não vale para a interestadual', async () => {
    const deps = engine(ruleRepository([['empresa.icms.geral.SINTETICO', { taxKind: 'icms', match: {}, ratePpm: 180000 }]]));
    const gaps = await gapsOf(input({ recipient: { uf: 'RJ', cityIbge: '3304557' } }), deps);
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_APPLICABLE', message: expect.stringContaining('não diz a UF de destino') })]);
    // A mesma regra vale na interna.
    const internal = await calculate(input(), deps);
    expect(lineOf(internal, 'icms')).toMatchObject({ amountCents: 18000 });
  });

  it('regra da empresa com UF de destino explícita vence a interestadual nacional', async () => {
    const deps = engine(ruleRepository([['empresa.icms.sp-rj.SINTETICO', { taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'RJ' }, ratePpm: 40000 }]]));
    const result = await calculate(input({ recipient: { uf: 'RJ', cityIbge: '3304557' } }), deps);
    expect(lineOf(result, 'icms')).toMatchObject({ ratePpm: 40000, amountCents: 4000 });
  });

  it('mercadoria importada (origem 1) na interestadual recusa citando a Resolução do Senado 13/2012', async () => {
    const gaps = await gapsOf(input({ recipient: { uf: 'RJ', cityIbge: '3304557' }, items: [item({ origin: 1 })] }), engine(ruleRepository([])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED', message: expect.stringContaining('Resolução do Senado 13/2012') })]);
  });

  it('A-01: interestadual com item sem origem da mercadoria → lacuna pedindo a origem, sem ICMS calculado', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]));
    const gaps = await gapsOf(input({ recipient: { uf: 'RJ', cityIbge: '3304557' }, items: [item({ origin: null })],
      operation: operation({ icms: { cst: '00' } }) }), deps);
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', itemId: 'item-1', taxKind: 'icms',
      message: expect.stringContaining('origem da mercadoria') })]);
    // Na operação interna a origem não muda a alíquota: calcula normalmente.
    const internal = await calculate(input({ items: [item({ origin: null })] }), deps);
    expect(lineOf(internal, 'icms')).toMatchObject({ amountCents: 18000 });
  });

  it('CST de ICMS monofásico (combustível) recusa: fora do escopo (PEND-48)', async () => {
    const gaps = await gapsOf(input({ operation: operation({ icms: { cst: '02' } }) }), engine(ruleRepository([internalIcms('SP', 180000)])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED', message: expect.stringContaining('PEND-48') })]);
  });

  it.each([['51'], ['90'], ['30']])('CST %s ainda não calculado → recusa clara', async (cst) => {
    const gaps = await gapsOf(input({ operation: operation({ icms: { cst } }) }), engine(ruleRepository([internalIcms('SP', 180000)])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED', taxKind: 'icms' })]);
  });

  it('sem CST na regra de operação → lacuna para o contador completar', async () => {
    const gaps = await gapsOf(input({ operation: operation({ icms: { cst: null } }) }), engine(ruleRepository([internalIcms('SP', 180000)])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', message: expect.stringContaining('CST do ICMS') })]);
  });

  it('CST 20 sem redução e CST 00 com redução → lacuna', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]));
    expect(await gapsOf(input({ operation: operation({ icms: { cst: '20' } }) }), deps))
      .toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', message: expect.stringContaining('percentual de redução') })]);
    expect(await gapsOf(input({ operation: operation({ icms: { cst: '00', baseReductionPpm: 100000 } }) }), deps))
      .toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', message: expect.stringContaining('não tem redução') })]);
  });

  it.each([['40'], ['41'], ['50']])('CST %s não destaca ICMS', async (cst) => {
    const result = await calculate(input({ operation: operation({ icms: { cst } }) }), engine(ruleRepository([])));
    expect(lineOf(result, 'icms')).toBeUndefined();
    expect(result.totals.icms.amountCents).toBe(0);
  });

  it('CST 60 não destaca e avisa', async () => {
    const result = await calculate(input({ operation: operation({ icms: { cst: '60' } }) }), engine(ruleRepository([])));
    expect(lineOf(result, 'icms')).toBeUndefined();
    expect(result.items[0]!.warnings.join(' ')).toContain('substituição tributária');
  });

  it('frete, seguro e outras despesas entram na base; desconto incondicional sai', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]));
    const result = await calculate(input({ header: { freightCents: 5000, insuranceCents: 1000, otherCents: 500, discountCents: 2000 },
      items: [item({ discountCents: 3000 })] }), deps);
    // 100000 − 3000 − 2000 + 5000 + 1000 + 500 = 101500
    expect(lineOf(result, 'icms')).toMatchObject({ baseCents: 101500, amountCents: 18270 });
    expect(result.totals.documentCents).toBe(101500);
  });

  it('FCP próprio na interna quando há regra da UF (configuração SINTETICO)', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000), ['empresa.fcp.sp.SINTETICO', { taxKind: 'fcp', match: { ufDestination: 'SP' }, ratePpm: 20000 }]]));
    const result = await calculate(input(), deps);
    expect(lineOf(result, 'fcp')).toMatchObject({ baseCents: 100000, ratePpm: 20000, amountCents: 2000 });
  });

  it('exportação: CST 41 sem ICMS e CFOP de exportação; CST tributado recusa', async () => {
    const exportInput = (cst: string) => input({ recipient: { kind: 'exterior', uf: 'EX', cityIbge: null, icmsTaxpayer: '9', finalConsumer: false },
      operation: operation({ icms: { cst } }) });
    const ok = await calculate(exportInput('41'), engine(ruleRepository([])));
    expect(ok.items[0]!.cfop).toBe('7102');
    expect(lineOf(ok, 'icms')).toBeUndefined();
    expect(await gapsOf(exportInput('00'), engine(ruleRepository([]))))
      .toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED', message: expect.stringContaining('Exportação') })]);
  });

  it('regra de operação sem CFOP interestadual → lacuna', async () => {
    const gaps = await gapsOf(input({ recipient: { uf: 'RJ', cityIbge: '3304557' }, operation: operation({ cfopInterstate: null }) }), engine(ruleRepository([])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', itemId: null, message: expect.stringContaining('interestadual') })]);
  });

  it('CFOP com alcance errado → lacuna', async () => {
    const gaps = await gapsOf(input({ operation: operation({ cfopInternal: '6102' }) }), engine(ruleRepository([internalIcms('SP', 180000)])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', message: expect.stringContaining('não é de operação interna') })]);
  });

  it('código fiscal fora de vigência na data do fato → recusa (a B6 só avisa no cadastro)', async () => {
    const gaps = await gapsOf(input({ items: [item({ ncm: NCM_OLD })] }), engine(ruleRepository([internalIcms('SP', 180000)])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'FISCAL_CODE_NOT_VALID_ON', itemId: 'item-1', message: expect.stringContaining('01/07/2026') })]);
  });

  it('código que não existe e tabela não carregada → recusa', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]));
    expect(await gapsOf(input({ items: [item({ ncm: '12345678' })] }), deps)).toEqual([expect.objectContaining({ code: 'FISCAL_CODE_NOT_FOUND' })]);
    const noCfop = engine(ruleRepository([internalIcms('SP', 180000)]), { rows: referenceRows().filter((row) => row.type !== 'cfop') });
    expect(await gapsOf(input(), noCfop)).toEqual([expect.objectContaining({ code: 'FISCAL_CODE_TABLE_MISSING', message: expect.stringContaining('CFOP') })]);
  });

  it('produto sem NCM na NF-e → lacuna', async () => {
    const gaps = await gapsOf(input({ items: [item({ ncm: null })] }), engine(ruleRepository([internalIcms('SP', 180000)])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', message: expect.stringContaining('sem NCM') })]);
  });

  it('CEST informado é conferido na data', async () => {
    const gaps = await gapsOf(input({ items: [item({ cest: '0100100' })] }), engine(ruleRepository([internalIcms('SP', 180000)])));
    expect(gaps).toEqual([expect.objectContaining({ code: 'FISCAL_CODE_NOT_FOUND', message: expect.stringContaining('CEST') })]);
  });
});

describe('F4-C3: Simples Nacional (CSOSN)', () => {
  const simples = profile({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' });

  it('Simples CSOSN 102 não destaca ICMS', async () => {
    const result = await calculate(input({ emitter: { profile: simples }, operation: operation({ icms: { cst: null, csosn: '102' } }) }),
      engine(ruleRepository([])));
    expect(lineOf(result, 'icms')).toBeUndefined();
    expect(lineOf(result, 'pis')).toBeUndefined();
    expect(result.totals.documentCents).toBe(100000);
  });

  it('CSOSN 101: crédito do Simples só informado (pCredSN da regra de operação)', async () => {
    const result = await calculate(input({ emitter: { profile: simples }, operation: operation({ icms: { cst: null, csosn: '101', ratePpm: 25600 } }) }),
      engine(ruleRepository([])));
    expect(lineOf(result, 'icms')).toMatchObject({ cst: '101', baseCents: 100000, ratePpm: 25600, amountCents: 2560, informative: true });
  });

  it('CSOSN 101 sem pCredSN → lacuna; sem CSOSN → lacuna; CSOSN 900 não calculado', async () => {
    const deps = engine(ruleRepository([]));
    expect(await gapsOf(input({ emitter: { profile: simples }, operation: operation({ icms: { cst: null, csosn: '101' } }) }), deps))
      .toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', message: expect.stringContaining('pCredSN') })]);
    expect(await gapsOf(input({ emitter: { profile: simples }, operation: operation({ icms: { cst: null, csosn: null } }) }), deps))
      .toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', message: expect.stringContaining('CSOSN') })]);
    expect(await gapsOf(input({ emitter: { profile: simples }, operation: operation({ icms: { cst: null, csosn: '900' } }) }), deps))
      .toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED' })]);
  });

  it('CSOSN 500 avisa ST anterior', async () => {
    const result = await calculate(input({ emitter: { profile: simples }, operation: operation({ icms: { cst: null, csosn: '500' } }) }), engine(ruleRepository([])));
    expect(result.items[0]!.warnings.join(' ')).toContain('substituição tributária');
  });
});
