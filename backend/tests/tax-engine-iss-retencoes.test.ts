import { describe, expect, it } from 'vitest';

import { calculateTaxes, waived, WITHHOLDING_WAIVERS } from '../api/src/fiscal/tax-engine/index.js';
import {
  calculate,
  engine,
  gapsOf,
  input,
  item,
  LC116_A,
  lineOf,
  nationalRule,
  operation,
  profile,
  ruleRepository,
} from './helpers/tax-engine-fixtures.js';

import type { WithholdingInput } from '../api/src/fiscal/tax-engine/index.js';

/*
 * F4-C3: ISS (LC 116/2003, arts. 3º e 7º; alíquota municipal = configuração SINTETICO da empresa de teste) e retenções
 * federais da NFS-e (Lei 10.833/2003, arts. 30 a 32; IN RFB 1.234/2012; Decreto 9.580/2018, art. 714; IN RFB 2.110/2022,
 * art. 110). As alíquotas de retenção vêm das regras nacionais REAIS do nacionais.json.
 */

const service = (overrides: Parameters<typeof operation>[0] = {}) => operation({
  name: 'Prestação de serviço SINTETICO', documentType: 'nfse', cfopInternal: null, cfopInterstate: null, cfopExport: null,
  icms: { cst: null }, pisCofins: { cst: '01' }, ...overrides,
  iss: { lc116: LC116_A, ratePpm: 50000, retained: false, ...overrides.iss },
});
const nfse = (overrides: Parameters<typeof input>[0] = {}) => input({
  documentType: 'nfse', operation: service(), items: [item({ ncm: null, description: 'Serviço SINTETICO' })], ...overrides,
});
const withholding = (overrides: Partial<WithholdingInput>): WithholdingInput => ({ federal: 'nenhuma', irrf: false, inss: false, ...overrides });
const deps = () => engine(ruleRepository([]));
const amountOf = (base: number, ppm: number) => Number((BigInt(base) * BigInt(ppm) + 500_000n) / 1_000_000n);

describe('F4-C3: ISS', () => {
  it('ISS retido reduz o líquido esperado', async () => {
    const result = await calculate(nfse({ operation: service({ iss: { retained: true } }) }), deps());
    expect(lineOf(result, 'iss')).toMatchObject({ baseCents: 100000, ratePpm: 50000, amountCents: 5000, withheld: true, informative: false });
    expect(result.items[0]!.cfop).toBeNull();
    expect(result.totals).toMatchObject({ documentCents: 100000, withheldCents: 5000, expectedNetCents: 95000 });
  });

  it('sem retenção: ISS por dentro, líquido = total', async () => {
    const result = await calculate(nfse(), deps());
    expect(lineOf(result, 'iss')).toMatchObject({ amountCents: 5000, withheld: false });
    expect(result.totals.expectedNetCents).toBe(100000);
  });

  it('retenção vazia na regra de operação segue o padrão do perfil', async () => {
    const result = await calculate(nfse({ operation: service({ iss: { retained: null } }), emitter: { profile: profile({ issRetentionDefault: true }) } }), deps());
    expect(lineOf(result, 'iss')).toMatchObject({ withheld: true });
  });

  it('alíquota da regra de ISS da empresa no município de incidência', async () => {
    const repo = ruleRepository([['empresa.iss.0107.SINTETICO', { taxKind: 'iss', match: { lc116: LC116_A }, ratePpm: 20000 }]]);
    const result = await calculate(nfse({ operation: service({ iss: { ratePpm: null } }) }), engine(repo));
    expect(lineOf(result, 'iss')).toMatchObject({ ratePpm: 20000, amountCents: 2000, ruleId: 'empresa.iss.0107.SINTETICO' });
  });

  it('sem alíquota de ISS → lacuna diz o que cadastrar', async () => {
    const gaps = await gapsOf(nfse({ operation: service({ iss: { ratePpm: null } }) }), deps());
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_FOUND', taxKind: 'iss', message: expect.stringContaining('01.07') })]);
  });

  it('Simples sem retenção: ISS só informativo (vai no DAS); com retenção, retido', async () => {
    const simples = profile({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' });
    const own = await calculate(nfse({ emitter: { profile: simples } }), deps());
    expect(lineOf(own, 'iss')).toMatchObject({ informative: true, withheld: false });
    expect(lineOf(own, 'pis')).toBeUndefined();
    const retained = await calculate(nfse({ emitter: { profile: simples }, operation: service({ iss: { retained: true } }) }), deps());
    expect(lineOf(retained, 'iss')).toMatchObject({ informative: false, withheld: true });
  });

  it('serviço sem item da LC 116 → lacuna; item da LC 116 do item vence o da regra', async () => {
    const gaps = await gapsOf(nfse({ operation: service({ iss: { lc116: null } }) }), deps());
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', taxKind: 'iss', message: expect.stringContaining('LC 116') })]);
    const result = await calculate(nfse({ items: [item({ ncm: null, lc116: '1705' })] }), deps());
    expect(lineOf(result, 'iss')).toBeDefined();
    expect(await gapsOf(nfse({ items: [item({ ncm: null, lc116: '9999' })] }), deps()))
      .toEqual([expect.objectContaining({ code: 'FISCAL_CODE_NOT_FOUND', taxKind: 'iss' })]);
  });

  it('NBS informada é conferida', async () => {
    expect(await gapsOf(nfse({ items: [item({ ncm: null, nbs: '101011100' })] }), deps()))
      .toEqual([expect.objectContaining({ code: 'FISCAL_CODE_TABLE_MISSING', message: expect.stringContaining('NBS') })]);
  });

  it('ISS em outro município com a alíquota da regra de operação avisa', async () => {
    const result = await calculate(nfse({ header: { serviceCityIbge: '3304557' } }), deps());
    expect(result.items[0]!.warnings.join(' ')).toContain('município diferente');
  });

  it('NFS-e com frete ou retenção em NF-e → insumo inválido', async () => {
    await expect(calculateTaxes(nfse({ header: { freightCents: 100 } }), deps())).rejects.toMatchObject({ code: 'TAX_CALCULATION_INPUT_INVALID', statusCode: 400 });
    await expect(calculateTaxes(input({ header: { withholding: withholding({ inss: true }) } }), deps())).rejects.toMatchObject({ code: 'TAX_CALCULATION_INPUT_INVALID' });
  });
});

describe('F4-C3: retenções federais', () => {
  const pis = () => nationalRule('nacional.pis-retido.lei-10833').ratePpm!;
  const cofins = () => nationalRule('nacional.cofins-retida.lei-10833').ratePpm!;
  const csll = () => nationalRule('nacional.csll-retida.lei-10833').ratePpm!;

  it('acima do limite: PIS, COFINS e CSLL retidos (Lei 10.833, art. 31) reduzem o líquido', async () => {
    const result = await calculate(nfse({ header: { withholding: withholding({ federal: 'pj_privada' }) } }), deps());
    const expected = amountOf(100000, pis()) + amountOf(100000, cofins()) + amountOf(100000, csll());
    expect(lineOf(result, 'pis_retido')).toMatchObject({ amountCents: amountOf(100000, pis()), withheld: true, ruleId: 'nacional.pis-retido.lei-10833' });
    expect(lineOf(result, 'cofins_retido')).toMatchObject({ amountCents: amountOf(100000, cofins()), withheld: true });
    expect(lineOf(result, 'csll')).toMatchObject({ amountCents: amountOf(100000, csll()), withheld: true });
    expect(result.totals.withheldCents).toBe(expected);
    expect(result.totals.expectedNetCents).toBe(100000 - expected);
  });

  it('retenções federais abaixo do limite de dispensa não retêm', async () => {
    const result = await calculate(nfse({ items: [item({ ncm: null, unitCents: 20000 })], header: { withholding: withholding({ federal: 'pj_privada' }) } }), deps());
    expect(result.items[0]!.taxes.filter((tax) => tax.withheld)).toEqual([]);
    expect(result.warnings.join(' ')).toContain('dispensada');
    // Exatamente R$ 10,00 (igual ou inferior) também é dispensado na Lei 10.833.
    const exact = await calculate(nfse({ items: [item({ ncm: null, unitCents: 21505 })], header: { withholding: withholding({ federal: 'pj_privada' }) } }), deps());
    expect(exact.totals.withheldCents).toBe(0);
    expect(waived(1000, WITHHOLDING_WAIVERS.pj_privada)).toBe(true);
    expect(waived(1000, WITHHOLDING_WAIVERS.orgao_federal)).toBe(false);
  });

  it('órgão federal: IR pela regra da empresa (Anexo I); dispensa só abaixo de R$ 10,00 (IN RFB 1.234, art. 3º, § 6º)', async () => {
    const federal = { header: { withholding: withholding({ federal: 'orgao_federal' }) } };
    expect(await gapsOf(nfse(federal), deps()))
      .toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_APPLICABLE', taxKind: 'irrf', message: expect.stringContaining('Anexo I') })]);
    const repo = ruleRepository([['empresa.irrf.orgao-federal.SINTETICO', { taxKind: 'irrf', match: { operationId: operation().id }, ratePpm: 48000 }]]);
    const exact = await calculate(nfse({ items: [item({ ncm: null, unitCents: 10582 })], ...federal }), engine(repo));
    expect(exact.totals.withheldCents).toBe(1000); // exatamente R$ 10,00: não é "inferior", retém
    const small = await calculate(nfse({ items: [item({ ncm: null, unitCents: 10000 })], ...federal }), engine(repo));
    expect(small.totals.withheldCents).toBe(0);
  });

  it('prestador do Simples não sofre retenção de PIS, COFINS e CSLL', async () => {
    const simples = profile({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' });
    const result = await calculate(nfse({ emitter: { profile: simples }, header: { withholding: withholding({ federal: 'pj_privada' }) } }), deps());
    expect(result.totals.withheldCents).toBe(0);
    expect(result.warnings.join(' ')).toContain('art. 32, III');
  });

  it('IRRF de serviço profissional e INSS da cessão de mão de obra pelas regras nacionais', async () => {
    const irrf = nationalRule('nacional.irrf.servicos-profissionais').ratePpm!;
    const inss = nationalRule('nacional.inss.cessao-mao-de-obra').ratePpm!;
    const result = await calculate(nfse({ header: { withholding: withholding({ irrf: true, inss: true }) } }), deps());
    expect(lineOf(result, 'irrf')).toMatchObject({ amountCents: amountOf(100000, irrf), withheld: true });
    expect(lineOf(result, 'inss')).toMatchObject({ amountCents: amountOf(100000, inss), withheld: true });
    expect(result.warnings).toEqual([]);
  });

  it('INSS: 11% abaixo de R$ 10,00 na nota não retém e avisa; a partir de R$ 10,00, retém (IN RFB 2.110, arts. 115, I, e 238)', async () => {
    const of = (...cents: number[]) => calculate(nfse({ items: cents.map((unitCents, index) => item({ itemId: `item-${index + 1}-SINTETICO`, ncm: null, unitCents })),
      header: { withholding: withholding({ inss: true }) } }), deps());
    const small = await of(9086); // 11% = R$ 9,99
    expect(small.totals).toMatchObject({ withheldCents: 0, expectedNetCents: 9086 });
    expect(small.warnings.join(' ')).toContain('dispensada (Instrução Normativa RFB nº 2.110, arts. 115, I, e 238)');
    const limit = await of(9091); // 11% = R$ 10,00
    expect(limit.totals).toMatchObject({ withheldCents: 1000, expectedNetCents: 8091 });
    expect(limit.warnings).toEqual([]);
    // O limite é da nota inteira, não do item.
    expect((await of(5000, 5000)).totals.withheldCents).toBe(1100);
  });

  it('sem regra de retenção → lacuna', async () => {
    const gaps = await gapsOf(nfse({ operation: service({ pisCofins: { cst: '07' } }), header: { withholding: withholding({ inss: true }) } }),
      engine(ruleRepository([], { national: false })));
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_FOUND', taxKind: 'inss' })]);
  });

  it('retenção com regra sem alíquota → lacuna', async () => {
    const repo = ruleRepository([['empresa.inss.sem-aliquota.SINTETICO', { taxKind: 'inss', match: {} }]]);
    expect(await gapsOf(nfse({ header: { withholding: withholding({ inss: true }) } }), engine(repo)))
      .toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_APPLICABLE', taxKind: 'inss' })]);
  });
});
