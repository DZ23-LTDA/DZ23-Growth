import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { percentToPpm } from '../shared/src/fiscal-math.js';
import { bindTaxRuleResolver, calculateTaxes, TaxCalculationError } from '../api/src/fiscal/tax-engine/index.js';
import { fiscalEngineDependencies } from '../api/src/fiscal/tax-engine/preview.service.js';
import { calculateUtilityTaxes } from '../api/src/fiscal/tax-engine/utility/utility-tax.js';
import { InMemoryTaxRuleRepository } from '../api/src/fiscal/tax-rules/index.js';
import { BACKEND, CATALOG_RECORDED_AT, catalogEntries, catalogEntry, COMPANY, MATRIZ, officialCodeLookup, operationFor, profileFor, recordScenarioRules, resolverOf,
  TENANT } from './helpers/fiscal-cenarios.js';

import type { FiscalProfileVersion, OperationRule } from '../api/src/fiscal/profile/fiscal-profile.types.js';
import type { TaxCalculationInput, TaxCalculationResult, TaxGap } from '../api/src/fiscal/tax-engine/index.js';
import type { UtilityTaxInput } from '../api/src/fiscal/tax-engine/utility/utility-tax.js';
import type { ScenarioRule } from './helpers/fiscal-cenarios.js';

/*
 * R27-B1 (REQ-R27-014 a 017; R-27-15): regras de 2027 no motor. Os valores vêm de duas tabelas feitas fora do DZ23:
 * `valores.SINTETICO.json` (K1, ICMS sem CBS e IBS na base) e `icms-com-cbs-ibs.SINTETICO.json` (B1, os dois modos). ICMS e
 * ISS são configuração SINTETICO da empresa; CBS, IBS, PIS, COFINS, Simples, MEI e o ato do Paraná vêm do catálogo.
 */

const fixture = <T>(name: string) => JSON.parse(readFileSync(join(BACKEND, 'tests', 'fixtures', 'reforma-2027', `${name}.SINTETICO.json`), 'utf8')) as T;
interface Linha { semImpostoCents: number; baseCents: number; dentroCents: number[]; calculadoCents: { cbs: number; ibs_uf: number; ibs_mun: number }; pagaCents: number }
const K1 = fixture<{ casos: Record<string, { linhas: Linha[]; nota?: Array<{ vProdCents: number; vDescCents: number; vFreteCents: number }> }> }>('valores').casos;
/** [base do ICMS, ICMS, base da CBS, CBS, IBS da UF, IBS do município, cliente paga, centavo que sobra na base do ICMS]. */
type Conta = [number, number, number, number, number, number, number, number];
const B1 = fixture<{ parana: { semImposto: number; icmsPpm: number; cbsPpm: number; linha: Conta }; casos: Array<{ semImposto: number; icmsPpm: number; dentro: Conta; fora: Conta }>;
  semFecharExato: { casos: Array<{ semImposto: number; icmsPpm: number; dentro: Conta }> } }>('icms-com-cbs-ibs');

const CITY: Record<string, string> = { SP: '3550308', MG: '3106200', PR: '4106902', RJ: '3304557' };
const DENTRO = 'efeito:cbs-ibs-na-base-do-icms';
const FORA = 'efeito:cbs-ibs-fora-da-base-do-icms';
const BASE_DO_ICMS = { operationId: 'base-do-icms:cbs-ibs' };
const icms = (uf: string, ratePpm: number, to = uf): ScenarioRule => ({ id: `empresa.icms.${uf}.${to}.SINTETICO`, taxKind: 'icms', ratePpm, match: { ufOrigin: uf, ufDestination: to } });
/** Escolha da empresa para um estado, com o motivo. Quem decidiu está na fonte SINTETICO (`validatedBy`). */
const contador = (etiquetas: string[], extra: Partial<ScenarioRule> = {}, uf = 'MG'): ScenarioRule => ({ id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', ratePpm: null,
  match: { ...BASE_DO_ICMS, ufOrigin: uf }, etiquetas, motivo: 'Orientação SINTETICO do contador para o estado', ...extra });

const REAL = { regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo' } as const;
const SIMPLES = { regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' } as const;
const MEI = { ...SIMPLES, regime: 'mei', crt: '4' } as const;

interface Venda {
  rules?: ScenarioRule[]; uf?: string; ufDestination?: string; date?: string; service?: boolean; profile?: Partial<FiscalProfileVersion>; operation?: Parameters<typeof operationFor>[0];
  items?: Array<Partial<TaxCalculationInput['items'][number]>>; header?: Partial<TaxCalculationInput['header']>; recipient?: Partial<TaxCalculationInput['recipient']>;
  purpose?: TaxCalculationInput['purpose']; selective?: boolean; originalFactDate?: string | null;
  /** Muda ou tira (`null`) uma regra do catálogo antes de gravar. */
  catalog?: (rule: Record<string, unknown> & { id: string }) => Record<string, unknown> | null;
}

function resolverFor({ rules = [], catalog = (rule) => rule }: Pick<Venda, 'rules' | 'catalog'>) {
  const repository = new InMemoryTaxRuleRepository();
  for (const entry of catalogEntries()) {
    const changed = catalog(entry);
    if (!changed) continue;
    const { id: _id, documentFile: _file, ...content } = changed;
    repository.record(entry.id, content, CATALOG_RECORDED_AT);
  }
  recordScenarioRules(repository, rules);
  return bindTaxRuleResolver(resolverOf(repository, '2027-04-28T00:00:00.000Z'), { tenantId: TENANT, companyId: COMPANY, establishmentId: MATRIZ });
}

function vender(venda: Venda = {}): Promise<TaxCalculationResult> {
  const { uf = 'MG', service = false } = venda;
  const profile: Partial<FiscalProfileVersion> = venda.profile ?? REAL;
  const to = venda.ufDestination ?? uf;
  const simples = profile.crt === '1' || profile.crt === '4';
  const input: TaxCalculationInput = {
    documentType: service ? 'nfse' : 'nfe', purpose: venda.purpose ?? 'normal', factDate: venda.date ?? '2027-03-04', knownAt: new Date('2027-04-27T12:00:00.000Z'),
    emitter: { establishmentId: MATRIZ, uf, cityIbge: CITY[uf]!, profile: profileFor(MATRIZ, profile) },
    recipient: { kind: 'pj', uf: to, cityIbge: CITY[to]!, icmsTaxpayer: service ? '9' : '1', finalConsumer: false, ...venda.recipient },
    operation: operationFor({
      purpose: venda.purpose ?? 'normal', pisCofins: { cst: null }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' },
      ...(service ? { documentType: 'nfse' as const, cfopInternal: null, cfopInterstate: null, cfopExport: null, icms: { cst: null }, iss: { lc116: '0107', ratePpm: 50_000, retained: false } } : {}),
      ...(simples ? { icms: { cst: null, csosn: '102' } } : {}), ...venda.operation,
    }),
    header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0, ...venda.header },
    items: (venda.items ?? [{ unitCents: 100_000 }]).map((item, index) => ({ itemId: `i${index + 1}`, description: 'Item SINTETICO', ncm: service ? null : '94036000', cest: null,
      origin: service ? null : 0, nbs: null, lc116: null, cclasstrib: null, indOp: null, quantity: '1', unitCents: 0, discountCents: 0, ...item })),
  };
  return calculateTaxes(input, fiscalEngineDependencies({ resolve: resolverFor(venda), codes: officialCodeLookup() },
    { selectiveTaxTrigger: () => venda.selective ?? false, originalFactDate: venda.originalFactDate ?? null }));
}

async function lacunas(venda: Venda): Promise<TaxGap[]> {
  try {
    await vender(venda);
  } catch (error) {
    if (error instanceof TaxCalculationError) return error.gaps;
    throw error;
  }
  throw new Error('o cálculo devia recusar');
}
const resumo = (gaps: readonly TaxGap[]) => gaps.map((gap) => `${gap.code} ${String(gap.taxKind)}`);

const valor = (result: TaxCalculationResult, kind: string, item = 0) => result.items[item]!.taxes.find((tax) => tax.taxKind === kind);
const conta = (result: TaxCalculationResult, item = 0) => [valor(result, 'icms', item)!.baseCents, valor(result, 'icms', item)!.amountCents, valor(result, 'cbs', item)!.baseCents,
  valor(result, 'cbs', item)!.amountCents, valor(result, 'ibs_uf', item)!.amountCents, valor(result, 'ibs_mun', item)!.amountCents];
const kinds = (result: TaxCalculationResult) => result.items.flatMap((item) => item.taxes.map((tax) => tax.taxKind));
const FORA_MG = [icms('MG', 180_000), contador([FORA])];

describe('catálogo de 2027', () => {
  const entry = (id: string) => catalogEntry(id) as unknown as { ratePpm: number | null; validFrom: string; validTo: string | null; scenarios: string[]; scope: unknown;
    source: { status: string; validatedBy: string | null; act: string; article: string } };

  it('CBS: 10,5 % da resolução menos 0,1 ponto do art. 347, só em 2027', () => {
    const cbs = entry('nacional.cbs.referencia-2027');
    expect(cbs.ratePpm).toBe(percentToPpm('10,5') - percentToPpm('0,1'));
    expect([cbs.validFrom, cbs.validTo, cbs.source.status]).toEqual(['2027-03-01', '2028-01-01', 'oficial']);
    expect(`${cbs.source.act} ${cbs.source.article}`).toMatch(/61, de 2026.*347/u);
    expect(entry('nacional.cbs.referencia-desde-2028').source.status).toBe('pendente_fonte');
  });

  it.each([
    ['nacional.pis.extinto-desde-2027', 'efeito:tributo-extinto'], ['nacional.cofins.extinto-desde-2027', 'efeito:tributo-extinto'],
    ['nacional.pis-retido.extinto-desde-2027', 'efeito:tributo-extinto'], ['nacional.cofins-retida.extinta-desde-2027', 'efeito:tributo-extinto'],
    ...['cbs', 'ibs-uf', 'ibs-mun'].flatMap((kind) => [[`nacional.${kind}.desde-2027.simples-nacional`, 'efeito:apurado-na-guia-unica'], [`nacional.${kind}.desde-2027.mei`, 'efeito:grupo-nao-informado']]),
    ['uf.pr.icms.base-com-cbs-ibs.2027-2032', DENTRO],
  ])('%s: oficial, sem alíquota, com %s e ainda não validada por contador', (id, tag) => {
    const rule = entry(id!);
    expect(rule).toMatchObject({ ratePpm: null, validFrom: id!.startsWith('uf.') ? '2027-01-01' : '2027-03-01', scenarios: id === 'uf.pr.icms.base-com-cbs-ibs.2027-2032' ? [tag, 'fonte:orientacao-do-estado'] : [tag] });
    expect(rule.source).toMatchObject({ status: 'oficial', validatedBy: null });
  });

  it('o que não tem fonte continua pendente: excesso de sublimite, imune e isenta, e São Paulo na base do ICMS', () => {
    for (const kind of ['cbs', 'ibs-uf', 'ibs-mun']) expect(entry(`nacional.${kind}.desde-2027.simples-excesso-sublimite`).source.status).toBe('pendente_fonte');
    expect(entry('uf.sp.icms.base-com-cbs-ibs.desde-2027')).toMatchObject({ ratePpm: null, scenarios: [], scope: { kind: 'uf', uf: 'SP' }, source: { status: 'pendente_fonte' } });
  });
});

describe('Real e Presumido em 2027: CBS e IBS por fora (tabela da K1)', () => {
  it('V01: 1.000,00 sem imposto; vNF 1.000,00; o cliente paga 1.086,10; motor v2; sem PIS, COFINS e CST deles', async () => {
    const result = await vender({ rules: FORA_MG });
    const linha = K1['V01']!.linhas[0]!;
    expect(conta(result)).toEqual([100_000, linha.dentroCents[0], linha.baseCents, linha.calculadoCents.cbs, linha.calculadoCents.ibs_uf, linha.calculadoCents.ibs_mun]);
    expect(result.totals).toMatchObject({ documentCents: 100_000, taxesOnTopCents: 8_610, payableCents: linha.pagaCents, expectedNetCents: linha.pagaCents });
    expect(result.engineVersion).toBe('fiscal-engine:v2');
    expect(kinds(result)).toEqual(['icms', 'cbs', 'ibs_uf', 'ibs_mun']);
    expect(result.rules.map((rule) => rule.id)).toEqual(expect.arrayContaining(['nacional.pis.extinto-desde-2027', 'nacional.cofins.extinto-desde-2027', 'empresa.icms.base-com-cbs-ibs.SINTETICO']));
  });

  it('V05: com o líquido da composição (produto, desconto e frete já sem imposto) a nota fecha em 885,00', async () => {
    const { linhas, nota } = K1['V05']!;
    const { vProdCents, vDescCents, vFreteCents } = nota![0]!;
    const result = await vender({ rules: FORA_MG, items: [{ quantity: '2', unitCents: vProdCents / 2 }], header: { discountCents: vDescCents, freightCents: vFreteCents } });
    expect(conta(result).slice(1)).toEqual([linhas[0]!.dentroCents[0], linhas[0]!.baseCents, ...Object.values(linhas[0]!.calculadoCents)]);
    expect(result.totals).toMatchObject({ productsCents: vProdCents, documentCents: linhas[0]!.semImpostoCents, payableCents: 88_500 });
  });

  it('V07: serviço de 1.000,00 com ISS de 5 %: paga 1.099,76, e ninguém pergunta a base do ICMS', async () => {
    const result = await vender({ service: true, rules: [] });
    const linha = K1['V07']!.linhas[0]!;
    expect([valor(result, 'iss')!.amountCents, valor(result, 'cbs')!.baseCents, ...['cbs', 'ibs_uf', 'ibs_mun'].map((kind) => valor(result, kind)!.amountCents)])
      .toEqual([linha.dentroCents[0], linha.baseCents, ...Object.values(linha.calculadoCents)]);
    expect(result.totals.payableCents).toBe(linha.pagaCents);
    expect(result.warnings.join(' '), 'a base do ISS não tem ato próprio').toMatch(/ISS foi calculado sem a CBS e o IBS na base/u);
    expect((await vender({ service: true, date: '2026-12-31', operation: { pisCofins: { cst: '01' } } })).warnings.join(' ')).not.toMatch(/ISS foi calculado/u);
  });

  it('V12: três itens com reduções de 0, 60 e 100 %, desconto e frete da composição: cada linha e o total batem', async () => {
    const { linhas, nota } = K1['V12']!;
    const cclasstrib = ['000001', '200035', '200003'];
    for (const [index, linha] of linhas.entries()) {
      const { vProdCents, vDescCents, vFreteCents } = nota![index]!;
      const result = await vender({ rules: FORA_MG, items: [{ unitCents: vProdCents, cclasstrib: cclasstrib[index]! }], header: { discountCents: vDescCents, freightCents: vFreteCents } });
      expect(conta(result).slice(1)).toEqual([linha.dentroCents[0], linha.baseCents, ...Object.values(linha.calculadoCents)]);
      expect(result.totals.documentCents + (result.totals.taxesOnTopCents ?? 0)).toBe(linha.pagaCents);
      expect('payableCents' in result.totals, 'sem CBS e IBS a cobrar o campo não aparece').toBe(index < 2);
    }
  });

  it('retenção na NFS-e: o que entra no caixa é o que o cliente paga menos o retido', async () => {
    const result = await vender({ service: true, operation: { iss: { lc116: '0107', ratePpm: 50_000, retained: true } } });
    expect(result.totals).toMatchObject({ withheldCents: 5_000, payableCents: 109_976, expectedNetCents: 104_976 });
  });
});

describe('os dois lados da virada', () => {
  const CST = { pisCofins: { cst: '01' } };

  it('31/12/2026: PIS e COFINS cobrados, CBS e IBS só destacados, motor v1 e nenhum campo novo', async () => {
    const result = await vender({ date: '2026-12-31', rules: [icms('MG', 180_000)], operation: CST });
    expect(kinds(result)).toEqual(['icms', 'pis', 'cofins', 'cbs', 'ibs_uf', 'ibs_mun']);
    expect(result.engineVersion).toBe('fiscal-engine:v1');
    expect(Object.keys(result.totals)).not.toContain('payableCents');
    expect(Object.keys(result.totals)).not.toContain('taxesOnTopCents');
    expect(result.totals.expectedNetCents).toBe(100_000);
  });

  it('31/12/2026: o CST do PIS/COFINS continua obrigatório; em 01/03/2027 a mesma operação não precisa dele', async () => {
    expect(resumo(await lacunas({ date: '2026-12-31', rules: FORA_MG }))).toEqual(['TAX_SETUP_MISSING pis']);
    expect(kinds(await vender({ date: '2027-03-01', rules: FORA_MG }))).toEqual(['icms', 'cbs', 'ibs_uf', 'ibs_mun']);
  });

  it('01/03/2027: a operação que ainda diz CST 01 também sai sem PIS e COFINS', async () => {
    expect(kinds(await vender({ date: '2027-03-01', rules: FORA_MG, operation: CST }))).toEqual(['icms', 'cbs', 'ibs_uf', 'ibs_mun']);
  });

  it.each([['Simples na guia única', SIMPLES], ['MEI', MEI]] as const)('V32, %s: 1.000,00 nas duas datas, sem linha e sem campo novo', async (_name, profile) => {
    const before = await vender({ date: '2026-12-31', profile, uf: 'SP' });
    const after = await vender({ date: '2027-03-01', profile, uf: 'SP' });
    for (const result of [before, after]) {
      expect(kinds(result)).toEqual([]);
      expect(result.totals).toMatchObject({ documentCents: 100_000, expectedNetCents: 100_000 });
      expect(Object.keys(result.totals)).not.toContain('payableCents');
    }
    expect([before.engineVersion, after.engineVersion]).toEqual(['fiscal-engine:v1', 'fiscal-engine:v2']);
  });
});

/*
 * CBS-MARCO-5: a empresa do Simples que optou por pagar CBS e IBS por fora apura os dois como qualquer empresa (LC 214/2025, art. 41, § 3º), com
 * as alíquotas gerais do catálogo, e o resto continua na guia única. O ICMS e o ISS da operação saem da base (art. 12, § 2º, V). Quando eles estão
 * dentro da guia única, nenhuma norma diz quanto é o de uma venda: recusa.
 */
describe('Simples que optou por pagar CBS e IBS por fora', () => {
  const POR_FORA = { ...SIMPLES, ibsCbsRegime: 'simples_hibrido' } as const;
  const venda = (csosn: string, extra: Venda = {}): Venda => ({ profile: POR_FORA, uf: 'SP', operation: { icms: { cst: null, csosn } }, ...extra });
  const reforma = (result: TaxCalculationResult) => ['cbs', 'ibs_uf', 'ibs_mun'].map((kind) => [valor(result, kind)!.baseCents, valor(result, kind)!.ratePpm, valor(result, kind)!.amountCents, valor(result, kind)!.informative]);

  it.each(['103', '500'])('CSOSN %s em 01/03/2027, sem ICMS na guia única: 1.000,00 mais 104,00 de CBS e 1,00 de IBS, pelas alíquotas gerais', async (csosn) => {
    const result = await vender(venda(csosn, { date: '2027-03-01' }));
    expect(reforma(result)).toEqual([[100_000, 104_000, 10_400, false], [100_000, 500, 50, false], [100_000, 500, 50, false]]);
    expect(result.totals).toMatchObject({ documentCents: 100_000, taxesOnTopCents: 10_500, payableCents: 110_500 });
    expect(result.engineVersion).toBe('fiscal-engine:v2');
    expect(result.rules.map((rule) => rule.id)).toEqual(expect.arrayContaining(['nacional.cbs.referencia-2027', 'nacional.ibs-uf.transicao-2027-2028', 'nacional.ibs-mun.transicao-2027-2028']));
    expect(result.rules.map((rule) => rule.id).join(' ')).not.toContain('simples-nacional');
  });

  it('28/02/2027: nada é cobrado nem destacado, como a Resolução CGSN 200 manda', async () => {
    const result = await vender(venda('500', { date: '2027-02-28' }));
    expect(kinds(result)).toEqual([]);
    expect(result.totals).not.toHaveProperty('payableCents');
  });

  it('2028: a CBS ainda não tem alíquota publicada, e o cálculo recusa como nas outras empresas', async () => {
    expect(resumo(await lacunas(venda('500', { date: '2028-01-03' })))).toContain('TAX_RULE_PENDING_OFFICIAL_SOURCE cbs');
  });

  it.each([
    ['101', /ICMS desta venda está dentro da guia única/u], ['102', /ICMS desta venda está dentro da guia única/u],
    ['300', /código de atividade do Simples/u], ['400', /código de atividade do Simples/u],
  ] as const)('CSOSN %s: recusa com o motivo, a norma e o que fazer', async (csosn, motivo) => {
    const gaps = await lacunas(venda(csosn, { operation: { icms: { cst: null, csosn, ...(csosn === '101' ? { ratePpm: 12_500 } : {}) } } }));
    expect(resumo(gaps)).toEqual(['TAX_CALCULATION_UNSUPPORTED cbs']);
    expect(gaps[0]!.message).toMatch(motivo);
    expect(gaps[0]!.message).toMatch(/por fora.*Nada foi calculado.*contador/su);
  });

  it('venda de produção própria: o IPI que continua na guia única também recusa', async () => {
    const gaps = await lacunas(venda('103', { operation: { icms: { cst: null, csosn: '103' }, cfopInternal: '5101' } }));
    expect(gaps.map((gap) => gap.message).join(' ')).toMatch(/IPI.*Zona Franca/su);
  });

  it('produto sem CBS e IBS (410): não há base a calcular, e a venda sai', async () => {
    const result = await vender(venda('102', { items: [{ unitCents: 100_000, cclasstrib: '410001' }] }));
    expect(kinds(result)).toEqual([]);
    expect(result.totals.documentCents).toBe(100_000);
  });

  it('serviço: com o ISS retido pelo cliente, o valor está na nota e sai da base; dentro da guia única, recusa', async () => {
    const servico = (retained: boolean): Venda => ({ profile: POR_FORA, uf: 'SP', service: true, operation: { icms: { cst: null }, iss: { lc116: '0107', ratePpm: 50_000, retained } } });
    expect(reforma(await vender(servico(true)))[0]).toEqual([95_000, 104_000, 9_880, false]);
    const gaps = await lacunas(servico(false));
    expect(resumo(gaps)).toEqual(['TAX_CALCULATION_UNSUPPORTED cbs']);
    expect(gaps[0]!.message).toMatch(/ISS deste serviço está dentro da guia única/u);
  });
});

describe('o que ainda não tem regra recusa com o motivo', () => {

  it('excesso de sublimite (CRT 2) e imune ou isenta: pendente de fonte', async () => {
    const excesso = await lacunas({ profile: { ...SIMPLES, regime: 'simples_excesso_sublimite', crt: '2' }, rules: FORA_MG });
    expect(resumo(excesso)).toEqual(expect.arrayContaining(['TAX_RULE_PENDING_OFFICIAL_SOURCE cbs']));
  });

  it('regra de PIS da empresa sem data de fim não faz o tributo voltar: pede para encerrar a regra', async () => {
    const pis = (taxKind: string): ScenarioRule => ({ id: `empresa.${taxKind}.SINTETICO`, taxKind, ratePpm: 6_500, match: { regime: 'lucro_real' } });
    const gaps = await lacunas({ rules: [...FORA_MG, pis('pis'), pis('cofins')], operation: { pisCofins: { cst: '01' } } });
    expect(resumo(gaps)).toEqual(['TAX_RULE_NOT_APPLICABLE pis', 'TAX_RULE_NOT_APPLICABLE cofins']);
    expect(gaps[0]!.message).toMatch(/Encerre a regra da empresa/u);
  });

  it('regra de PIS da empresa sem data de fim: recusa também quando a operação não tem CST ou tem CST sem valor', async () => {
    const rules = [...FORA_MG, ...['pis', 'cofins'].map((taxKind): ScenarioRule => ({ id: `empresa.${taxKind}.SINTETICO`, taxKind, ratePpm: 6_500, match: { regime: 'lucro_real' } }))];
    for (const cst of [null, '08']) {
      expect(resumo(await lacunas({ rules, operation: { pisCofins: { cst } } })), String(cst)).toEqual(['TAX_RULE_NOT_APPLICABLE pis', 'TAX_RULE_NOT_APPLICABLE cofins']);
    }
    expect(kinds(await vender({ date: '2026-12-31', rules, operation: { pisCofins: { cst: '01' } } }))).toEqual(expect.arrayContaining(['pis', 'cofins']));
  });

  it('retenção de PIS e COFINS cadastrada pela empresa não volta, nem em serviço sem CBS e IBS a cobrar', async () => {
    const venda: Venda = { service: true, items: [{ unitCents: 100_000, cclasstrib: '410001' }], header: { withholding: { federal: 'pj_privada', irrf: false, inss: false } } };
    const rules = ([['pis_retido', 6_500], ['cofins_retido', 30_000]] as const).map(([taxKind, ratePpm]) => ({ id: `empresa.${taxKind}.SINTETICO`, taxKind, ratePpm, match: {} }));
    const semRegra = await vender(venda);
    expect(semRegra.items[0]!.taxes.filter((tax) => tax.withheld).map((tax) => [tax.taxKind, tax.amountCents])).toEqual([]);
    const gaps = await lacunas({ ...venda, rules });
    expect(resumo(gaps)).toEqual(['TAX_RULE_NOT_APPLICABLE pis_retido', 'TAX_RULE_NOT_APPLICABLE cofins_retido']);
    expect(gaps[0]!.message).toMatch(/acabou em 01\/03\/2027/u);
    expect((await vender({ ...venda, rules, date: '2026-12-31', operation: { pisCofins: { cst: '01' } } })).totals.withheldCents).toBe(4_650);
  });

  it('sem a regra de extinção o motor não conclui sozinho que o tributo acabou', async () => {
    const gaps = await lacunas({ rules: FORA_MG, operation: { pisCofins: { cst: '01' } }, catalog: (rule) => (rule.id.includes('.extinto-') ? null : rule) });
    expect(resumo(gaps)).toEqual(['TAX_RULE_NOT_FOUND pis', 'TAX_RULE_NOT_FOUND cofins']);
  });

  it('comprador marcado como órgão federal na retenção: há redutor de compras públicas na CBS, e o DZ23 não o calcula; recusa em vez de cobrar a alíquota cheia', async () => {
    const retencao = (federal: 'nenhuma' | 'pj_privada' | 'orgao_federal') => ({ withholding: { federal, irrf: false, inss: false } });
    // A empresa cadastrou as retenções: sem a recusa, a conta sairia com a alíquota cheia.
    const servico = { service: true, rules: ([['pis_retido', 6_500], ['cofins_retido', 30_000], ['irrf', 12_000]] as const).map(([taxKind, ratePpm]) => ({ id: `empresa.${taxKind}.SINTETICO`, taxKind, ratePpm, match: {} })) };
    const gaps = await lacunas({ ...servico, header: retencao('orgao_federal') });
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED', itemId: null, taxKind: 'cbs' })]);
    expect(gaps[0]!.message).toMatch(/órgão público.*redução/u);
    expect(await lacunas({ service: true, header: retencao('orgao_federal') }), 'sem regra da empresa: só o motivo de verdade').toEqual(gaps);
    expect((await vender({ ...servico, header: retencao('nenhuma') })).totals.payableCents).toBeGreaterThan(100_000);
    // 31/12/2026 (ano-teste, sem cobrança) e Simples (LC 214, art. 472, parágrafo único, III): seguem como antes.
    expect((await vender({ ...servico, date: '2026-12-31', operation: { pisCofins: { cst: '01' } }, header: retencao('orgao_federal') })).totals).not.toHaveProperty('payableCents');
    expect((await vender({ ...servico, profile: SIMPLES, header: retencao('orgao_federal') })).totals).not.toHaveProperty('payableCents');
  });

  it.each([
    ['CSLL da empresa privada', { federal: 'pj_privada', irrf: false, inss: false }],
    ['IRRF', { federal: 'nenhuma', irrf: true, inss: false }],
    ['INSS', { federal: 'nenhuma', irrf: false, inss: true }],
  ] as const)('PEND-261, %s: com CBS e IBS cobrados, falta o ato que diga a base da retenção; recusa com esse motivo e não manda cadastrar regra', async (_name, withholding) => {
    const gaps = await lacunas({ service: true, header: { withholding } });
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED', itemId: null })]);
    expect(gaps[0]!.message).toMatch(/nenhum ato.*CBS e o IBS entram/u);
    expect(gaps[0]!.message).not.toMatch(/cadastre/iu);
    // Venda pequena: a dispensa de até R$ 10,00 também depende da base.
    expect(await lacunas({ service: true, items: [{ unitCents: 95_000 }], header: { withholding } })).toEqual(gaps);
    // 31/12/2026: retém como antes.
    expect((await vender({ service: true, date: '2026-12-31', operation: { pisCofins: { cst: '01' } }, header: { withholding } })).totals.withheldCents).toBeGreaterThan(0);
  });

  it('venda para o exterior é imune: com a classificação comum recusa, com a de exportação sai sem CBS e IBS', async () => {
    const exportacao: Venda = { ufDestination: 'EX', recipient: { kind: 'exterior', cityIbge: null, icmsTaxpayer: '9' }, operation: { icms: { cst: '41' } } };
    const gaps = await lacunas(exportacao);
    expect(resumo(gaps)).toEqual(['TAX_CALCULATION_UNSUPPORTED cbs']);
    expect(gaps[0]!.message).toMatch(/exterior.*imune.*410004/u);
    const certa = await vender({ ...exportacao, items: [{ unitCents: 100_000, cclasstrib: '410004' }] });
    expect('payableCents' in certa.totals).toBe(false);
    expect((await vender({ ...exportacao, date: '2026-12-31', operation: { icms: { cst: '41' }, pisCofins: { cst: '08' } } })).totals.documentCents).toBe(100_000);
    const servico = await lacunas({ ...exportacao, service: true, operation: {} });
    expect(servico.map((gap) => gap.message).join(' ')).toMatch(/consumido no Brasil/u);
  });

  it('empresa imune ou isenta: com a classificação comum recusa, com a de imunidade sai sem CBS e IBS', async () => {
    const imune: Venda = { profile: { regime: 'imune_isenta', pisCofinsRegime: 'cumulativo' }, operation: { icms: { cst: '41' } } };
    const gaps = await lacunas(imune);
    expect(resumo(gaps)).toEqual(['TAX_CALCULATION_UNSUPPORTED cbs']);
    expect(gaps[0]!.message).toMatch(/imune ou isenta.*410007/u);
    const certa = await vender({ ...imune, items: [{ unitCents: 100_000, cclasstrib: '410007' }] });
    expect('payableCents' in certa.totals).toBe(false);
    expect((await vender({ ...imune, date: '2026-12-31', operation: { icms: { cst: '41' }, pisCofins: { cst: '08' } } })).totals.documentCents).toBe(100_000);
  });

  it('Imposto Seletivo a cobrar: ainda não entra no total que o cliente paga, então recusa', async () => {
    const gaps = await lacunas({ rules: [...FORA_MG, { id: 'empresa.is.SINTETICO', taxKind: 'is', ratePpm: 10_000 }], selective: true });
    expect(resumo(gaps)).toContain('TAX_CALCULATION_UNSUPPORTED is');
  });
});

describe('CBS e IBS na base do ICMS: a resposta é do estado, por ato com vigência (R-27-15)', () => {
  it('exemplo da orientação oficial da Receita do PR (Boletim 028/2026): base de 123,64 e ICMS de 14,84', async () => {
    const { semImposto, icmsPpm, cbsPpm, linha } = B1.parana;
    const result = await vender({ uf: 'PR', rules: [icms('PR', icmsPpm)], items: [{ unitCents: semImposto }],
      catalog: (rule) => (rule.id === 'nacional.cbs.referencia-2027' ? { ...rule, ratePpm: cbsPpm } : rule) });
    expect(conta(result)).toEqual(linha.slice(0, 6));
    expect(conta(result).slice(0, 2)).toEqual([12_364, 1_484]);
    expect(result.totals.payableCents).toBe(12_364);
    expect(result.rules.map((rule) => rule.id)).toContain('uf.pr.icms.base-com-cbs-ibs.2027-2032');
  });

  it('a orientação da Receita do PR vale até 31/12/2032; depois o motor pergunta de novo', async () => {
    const cbs: ScenarioRule[] = ['cbs', 'ibs_uf', 'ibs_mun'].map((taxKind) => ({ id: `empresa.${taxKind}.SINTETICO`, taxKind, ratePpm: 10_000 }));
    expect((await vender({ uf: 'PR', date: '2032-12-31', rules: [icms('PR', 120_000), ...cbs] })).totals.payableCents).toBeGreaterThan(100_000);
    expect(resumo(await lacunas({ uf: 'PR', date: '2033-01-01', rules: [icms('PR', 120_000), ...cbs] }))).toEqual(['TAX_RULE_NOT_FOUND icms']);
  });

  it.each([['MG', 'TAX_RULE_NOT_FOUND icms'], ['SP', 'TAX_RULE_PENDING_OFFICIAL_SOURCE icms']])('%s sem regra: a nota com ICMS não calcula, e a mensagem diz o estado e o próximo passo', async (uf, code) => {
    const gaps = await lacunas({ uf, rules: [icms(uf, 180_000)] });
    expect(resumo(gaps)).toEqual([code]);
    expect(gaps[0]!.message).toContain(`base do ICMS em ${uf}`);
    expect(gaps[0]!.message).toMatch(/Configurações fiscais, na parte "CBS e IBS na base do ICMS".*Confirme antes com o seu contador/u);
  });

  it('só pergunta quando os dois lados existem: em 2026, sem ICMS e sem CBS a cobrar não há pergunta', async () => {
    await vender({ uf: 'SP', date: '2026-12-31', rules: [icms('SP', 180_000)], operation: { pisCofins: { cst: '01' } } });
    await vender({ uf: 'SP', operation: { icms: { cst: '41' } } });
    await vender({ uf: 'SP', rules: [icms('SP', 180_000)], items: [{ unitCents: 100_000, cclasstrib: '200003' }] });
  });

  it('estado com ato publicado: o ato vence a escolha da empresa, com ou sem estado nela, e a regra geral de ICMS não atrapalha', async () => {
    const base = { uf: 'PR', rules: [icms('PR', 195_000)] };
    const lei = conta(await vender(base));
    const geral: ScenarioRule = { id: 'empresa.icms.geral.SINTETICO', taxKind: 'icms', ratePpm: 180_000 };
    for (const rule of [contador([FORA], {}, 'PR'), contador([FORA], { match: BASE_DO_ICMS }), geral]) {
      const result = await vender({ ...base, rules: [...base.rules, rule] });
      expect(conta(result), JSON.stringify(rule)).toEqual(lei);
      expect(result.rules.map(({ id }) => id)).toContain('uf.pr.icms.base-com-cbs-ibs.2027-2032');
      expect(result.rules.map(({ id }) => id)).not.toContain(rule.id);
    }
  });

  it('sem ato do estado: vale a escolha da empresa para aquele estado, e só para ele', async () => {
    expect(conta(await vender({ uf: 'SP', rules: [icms('SP', 180_000), contador([DENTRO], {}, 'SP')] })).slice(0, 2)).toEqual([108_450, 19_521]);
    expect(resumo(await lacunas({ uf: 'RJ', rules: [icms('RJ', 180_000), contador([DENTRO], {}, 'SP')] }))).toEqual(['TAX_RULE_NOT_FOUND icms']);
  });

  it.each([
    ['sem estado', { match: BASE_DO_ICMS }, /não diz de qual estado/u], ['sem o motivo', { motivo: null }, /quem decidiu e por quê/u],
  ] as Array<[string, Partial<ScenarioRule>, RegExp]>)('escolha da empresa %s: não vale', async (_name, extra, message) => {
    const gaps = await lacunas({ rules: [icms('MG', 180_000), contador([FORA], extra)] });
    expect(resumo(gaps)).toEqual(['TAX_RULE_NOT_APPLICABLE icms']);
    expect(gaps[0]!.message).toMatch(message);
  });

  it.each([
    ['sem etiqueta', contador([])], ['com as duas etiquetas', contador([DENTRO, FORA])], ['com alíquota', contador([DENTRO], { ratePpm: 180_000 })],
  ] as Array<[string, ScenarioRule]>)('regra que não responde (%s): recusa e cita a regra', async (_name, rule) => {
    const gaps = await lacunas({ rules: [icms('MG', 180_000), rule] });
    expect(resumo(gaps)).toEqual(['TAX_RULE_NOT_APPLICABLE icms']);
    expect(gaps[0]!.message).toContain(rule.id);
  });

  it('a regra da base não serve de alíquota: sem alíquota interna o ICMS continua recusado', async () => {
    const gaps = await lacunas({ rules: [contador([FORA])] });
    expect(resumo(gaps)).toEqual(['TAX_RULE_NOT_APPLICABLE icms']);
    expect(gaps[0]!.message).toContain('Cadastre a alíquota interna de ICMS de MG');
  });

  it.each(B1.casos.map((caso) => [`${caso.semImposto} a ${caso.icmsPpm} ppm`, caso] as const))('tabela independente, %s: dentro e fora', async (_name, caso) => {
    for (const [tag, linha] of [[DENTRO, caso.dentro], [FORA, caso.fora]] as const) {
      const result = await vender({ rules: [icms('MG', caso.icmsPpm), contador([tag])], items: [{ unitCents: caso.semImposto }] });
      expect(conta(result), tag).toEqual(linha.slice(0, 6));
      expect(result.totals.documentCents + (result.totals.taxesOnTopCents ?? 0), tag).toBe(linha[6]);
    }
  });

  it('quando nenhum centavo fecha exato, a base do ICMS fica com 1 centavo a mais, nunca a menos', async () => {
    expect(B1.semFecharExato.casos.length).toBeGreaterThan(5);
    for (const caso of B1.semFecharExato.casos) {
      const result = await vender({ rules: [icms('MG', caso.icmsPpm), contador([DENTRO])], items: [{ unitCents: caso.semImposto }] });
      expect(conta(result)).toEqual(caso.dentro.slice(0, 6));
      expect(valor(result, 'icms')!.baseCents - caso.semImposto - result.totals.taxesOnTopCents!).toBe(1);
    }
  });

  it('vários itens com frete e desconto: cada item fecha sozinho, e o total é a soma', async () => {
    const rules = [icms('MG', 180_000), contador([DENTRO])];
    const items = [{ unitCents: 50_000 }, { unitCents: 30_000, cclasstrib: '200035' }, { unitCents: 20_000, cclasstrib: '200003' }];
    const result = await vender({ rules, items, header: { discountCents: 10_000, freightCents: 1_000 } });
    for (const [index, net] of [45_500, 27_300, 18_200].entries()) {
      const alone = await vender({ rules, items: [{ ...items[index], unitCents: net }] });
      expect(conta(result, index)).toEqual(conta(alone));
      expect(valor(result, 'icms', index)!.baseCents).toBe(net + (alone.totals.taxesOnTopCents ?? 0));
    }
    expect(result.totals.payableCents).toBe(91_000 + result.totals.taxesOnTopCents!);
  });

  describe('venda para outro estado', () => {
    const difal: ScenarioRule = { id: 'empresa.difal.rj.SINTETICO', taxKind: 'icms_difal', ratePpm: 200_000, match: { ufDestination: 'RJ' } };
    const consumer = { kind: 'pf', icmsTaxpayer: '9', finalConsumer: true } as const;

    it('contribuinte: vale a regra do estado de quem vende', async () => {
      const result = await vender({ uf: 'PR', ufDestination: 'RJ', rules: [icms('PR', 120_000, 'RJ')] });
      expect(conta(result).slice(0, 2)).toEqual(B1.casos.find((caso) => caso.semImposto === 100_000 && caso.icmsPpm === 120_000)!.dentro.slice(0, 2));
    });

    it('consumidor final (DIFAL): os dois estados precisam responder, e igual', async () => {
      const rules = [icms('PR', 120_000, 'RJ'), difal];
      expect(resumo(await lacunas({ uf: 'PR', ufDestination: 'RJ', recipient: consumer, rules }))).toEqual(['TAX_RULE_NOT_FOUND icms']);
      const both = await vender({ uf: 'PR', ufDestination: 'RJ', recipient: consumer, rules: [...rules, contador([DENTRO], {}, 'RJ')] });
      expect(valor(both, 'icms_difal')!.baseCents).toBe(valor(both, 'icms')!.baseCents);
      expect(valor(both, 'icms')!.baseCents).toBe(100_000 + both.totals.taxesOnTopCents!);
    });

    it('DIFAL com respostas diferentes nos dois estados: recusa', async () => {
      const rio = (rule: Record<string, unknown> & { id: string }) => (rule.id === 'uf.sp.icms.base-com-cbs-ibs.desde-2027'
        ? { ...rule, scope: { kind: 'uf', uf: 'RJ' }, scenarios: [FORA], source: { ...(rule.source as object), status: 'oficial' } } : rule);
      const gaps = await lacunas({ uf: 'PR', ufDestination: 'RJ', recipient: consumer, rules: [icms('PR', 120_000, 'RJ'), difal], catalog: rio });
      expect(resumo(gaps)).toEqual(['TAX_CALCULATION_UNSUPPORTED icms_difal']);
    });
  });

  it('substituição tributária com CBS e IBS dentro da base: sem fonte da conta, recusa; fora da base calcula como sempre', async () => {
    const st: ScenarioRule = { id: 'empresa.st.SINTETICO', taxKind: 'icms_st', ratePpm: 180_000, mvaPpm: 400_000, match: { ufDestination: 'MG' } };
    const operation = { icms: { cst: '10' } };
    expect(resumo(await lacunas({ rules: [icms('MG', 180_000), st, contador([DENTRO])], operation }))).toEqual(['TAX_CALCULATION_UNSUPPORTED icms_st']);
    const fora = await vender({ rules: [icms('MG', 180_000), st, contador([FORA])], operation });
    expect(fora.totals.documentCents).toBe(100_000 + valor(fora, 'icms_st')!.amountCents);
    expect(fora.totals.payableCents).toBe(fora.totals.documentCents + fora.totals.taxesOnTopCents!);
  });
});

describe('devolução em 2027 de nota de 2026', () => {
  it('segue a data da nota original: CBS e IBS só destacados, sem PIS e COFINS e sem total por fora', async () => {
    const result = await vender({ purpose: 'devolucao', originalFactDate: '2026-12-15', rules: [icms('MG', 180_000)] });
    expect(kinds(result)).toEqual(['icms', 'cbs', 'ibs_uf', 'ibs_mun']);
    expect(result.items[0]!.taxes.filter((tax) => tax.taxKind !== 'icms').every((tax) => tax.informative)).toBe(true);
    expect(Object.keys(result.totals)).not.toContain('payableCents');
  });
});

describe('complementar em 2027: vale a data do fato da nota original', () => {
  const complemento = (extra: Venda = {}): Venda => ({ purpose: 'complementar', originalFactDate: '2026-12-15', rules: [icms('MG', 180_000)], operation: { pisCofins: { cst: '01' } }, ...extra });

  it('nota de 2026: PIS e COFINS da época e CBS só informativa, com aviso', async () => {
    const result = await vender(complemento());
    expect(['pis', 'cofins'].map((kind) => valor(result, kind)!.amountCents)).toEqual([1_353, 6_232]);
    expect(valor(result, 'cbs')!.informative).toBe(true);
    expect(Object.keys(result.totals)).not.toContain('payableCents');
    expect(result.endedTaxes).toBeUndefined();
    expect(result.warnings.join(' ')).toMatch(/data da nota original/u);
    expect(resumo(await lacunas(complemento({ operation: {} }))), 'sem CST a nota não sai sem dizer nada').toEqual(['TAX_SETUP_MISSING pis']);
  });

  it('nota de 2027: sem PIS e COFINS, com CBS e IBS a cobrar', async () => {
    const result = await vender(complemento({ originalFactDate: '2027-03-04', rules: FORA_MG }));
    expect(kinds(result)).toEqual(['icms', 'cbs', 'ibs_uf', 'ibs_mun']);
    expect(result.totals.payableCents).toBe(108_610);
  });

  it('a alíquota do ICMS também é a da nota original', async () => {
    const antes = { ...icms('MG', 180_000), validTo: '2027-03-01' };
    const depois = { ...icms('MG', 190_000), id: 'empresa.icms.MG.nova.SINTETICO', validFrom: '2027-03-01' };
    expect(valor(await vender(complemento({ rules: [antes, depois] })), 'icms')!.ratePpm).toBe(180_000);
  });
});

describe('NFCom e NFGas: mesma extinção, com a trava fechada', () => {
  function cycle(patch: { date?: string; uf?: string; profile?: Partial<FiscalProfileVersion>; pisCst?: string | null } = {}): UtilityTaxInput {
    const uf = patch.uf ?? 'MG';
    return {
      model: 'nfcom', factDate: patch.date ?? '2027-03-04', knownAt: new Date('2027-04-27T12:00:00.000Z'),
      establishment: { uf, cityIbge: CITY[uf]!, profile: profileFor(MATRIZ, patch.profile ?? REAL) }, consumer: { uf, cityIbge: CITY[uf]! },
      operation: operationFor({ documentType: 'nfcom' as OperationRule['documentType'], cfopInternal: '5307', pisCofins: { cst: patch.pisCst ?? null }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } }),
      items: [{ itemId: 'i1', valueCents: 100_000 }],
    } as unknown as UtilityTaxInput;
  }
  const calcular = (input: UtilityTaxInput, rules: ScenarioRule[]) => calculateUtilityTaxes(input, { resolve: resolverFor({ rules }), codes: officialCodeLookup() });

  it('sem PIS, sem COFINS, sem CST e com os mesmos valores da NF-e quando a regra põe CBS e IBS fora da base', async () => {
    const result = await calcular(cycle(), FORA_MG);
    if (!result.ok) throw new Error(JSON.stringify(result.gaps));
    expect(result.items[0]).toMatchObject({ pis: null, cofins: null, baseCents: 82_000 });
    expect(result.items[0]!.lines.map((line) => [line.taxKind, line.amountCents])).toEqual([['icms', 18_000], ['cbs', 8_528], ['ibs_uf', 41], ['ibs_mun', 41]]);
    expect(result.engineVersion).toBe('fiscal-engine:v2');
  });

  it('em 31/12/2026 o CST continua obrigatório', async () => {
    expect(await calcular(cycle({ date: '2026-12-31' }), FORA_MG)).toMatchObject({ ok: false, gaps: [{ code: 'TAX_SETUP_MISSING', taxKind: 'pis' }] });
  });

  it('estado sem resposta recusa; CBS e IBS dentro da base também, porque esta nota ainda não faz a conta', async () => {
    expect(await calcular(cycle(), [icms('MG', 180_000)])).toMatchObject({ ok: false, gaps: [{ code: 'TAX_RULE_NOT_FOUND', taxKind: 'icms' }] });
    expect(await calcular(cycle({ uf: 'PR' }), [icms('PR', 120_000)])).toMatchObject({ ok: false, gaps: [{ code: 'TAX_CALCULATION_UNSUPPORTED', taxKind: 'icms' }] });
  });

  it('sem CBS a cobrar, com o PIS e a COFINS extintos, a versão do motor é a nova', async () => {
    const input = cycle();
    input.operation = { ...input.operation, ibsCbs: { ...input.operation.ibsCbs, cstIbsCbs: '410', cclasstrib: '410999' } };
    const result = await calcular(input, FORA_MG);
    if (!result.ok) throw new Error(JSON.stringify(result.gaps));
    expect(result.engineVersion).toBe('fiscal-engine:v2');
  });

  it('empresa imune ou isenta com classificação que cobra recusa', async () => {
    const result = await calcular(cycle({ profile: { regime: 'imune_isenta', pisCofinsRegime: 'cumulativo' } }), FORA_MG);
    expect(result.ok ? [] : result.gaps.map((gap) => gap.message).join(' ')).toMatch(/imune ou isenta/u);
  });

  it('Simples por fora não usa a regra da guia única', async () => {
    const result = await calcular(cycle({ profile: { ...SIMPLES, ibsCbsRegime: 'simples_hibrido' } }), []);
    expect(result.ok ? [] : result.gaps.map((gap) => gap.taxKind)).toEqual(expect.arrayContaining(['cbs']));
  });
});