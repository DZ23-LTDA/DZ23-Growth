import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildTaxCalculationSnapshot,
  calculateTaxes,
  InMemoryTaxCalculationRepository,
  WITHHOLDING_WAIVERS,
} from '../api/src/fiscal/tax-engine/index.js';
import { readNationalTaxRulesFile } from '../api/src/fiscal/tax-rules/index.js';
import {
  at,
  calculate,
  COMPANY,
  companyRule,
  engine,
  ESTABLISHMENT,
  gapsOf,
  input,
  internalIcms,
  item,
  KNOWN_AT,
  lineOf,
  NATIONAL_RULES_PATH,
  nationalRuleEntries,
  operation,
  OWNER,
  profile,
  RECORDED_AT,
  ruleRepository,
  TENANT,
} from './helpers/tax-engine-fixtures.js';
import { ORIGINALS_DIR, stubCatalog } from './helpers/regras-originais.js';

import type { ExtraItemTaxesResult, TaxEngineDependencies } from '../api/src/fiscal/tax-engine/index.js';

/*
 * F4-C3: totais (soma dos itens), rateio do cabeçalho, bi-temporal (factDate e knownAt do insumo, nunca o relógio),
 * snapshot, ponto de extensão da C4, conferência do insumo e as fontes oficiais das regras da C3. Alíquotas de empresa
 * SINTETICO (nunca lei).
 */

afterEach(() => {
  vi.useRealTimers();
});

describe('F4-C3: totais e rateio', () => {
  it('frete rateado nos itens sem perder centavo', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]));
    const result = await calculate(input({
      header: { freightCents: 1000, insuranceCents: 0, otherCents: 0, discountCents: 0 },
      items: [item({ itemId: 'a', unitCents: 3333 }), item({ itemId: 'b', unitCents: 3333 }), item({ itemId: 'c', unitCents: 3333 })],
    }), deps);
    expect(result.items.map((entry) => entry.allocated.freightCents)).toEqual([334, 333, 333]);
    expect(result.items.map((entry) => lineOf(result, 'icms', result.items.indexOf(entry))!.baseCents)).toEqual([3667, 3666, 3666]);
    // Imposto por item (NBR 5891) e total = soma dos itens.
    const perItem = result.items.map((entry) => entry.taxes.find((tax) => tax.taxKind === 'icms')!.amountCents);
    expect(perItem).toEqual([660, 660, 660]);
    expect(result.totals.icms.amountCents).toBe(1980);
    expect(result.totals.icms.baseCents).toBe(10999);
    expect(result.totals.productsCents).toBe(9999);
    expect(result.totals.documentCents).toBe(10999);
  });

  it('empate NBR 5891 por item e total = soma dos itens (nunca imposto sobre o total)', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 50000)]));
    const result = await calculate(input({ items: [item({ itemId: 'a', unitCents: 1250 }), item({ itemId: 'b', unitCents: 1250 })],
      operation: operation({ pisCofins: { cst: '07' } }) }), deps);
    expect(result.items.map((entry) => entry.taxes[0]!.amountCents)).toEqual([62, 62]);
    expect(result.totals.icms.amountCents).toBe(124);
  });

  it('desconto do cabeçalho rateado e quantidade decimal', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]));
    const result = await calculate(input({ header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 100 },
      items: [item({ itemId: 'a', unitCents: 1000, quantity: '2.5000' }), item({ itemId: 'b', unitCents: 500, quantity: '1' })] }), deps);
    expect(result.items.map((entry) => entry.grossCents)).toEqual([2500, 500]);
    expect(result.items.map((entry) => entry.allocated.discountCents)).toEqual([83, 17]);
    expect(result.totals.documentCents).toBe(2900);
  });

  it('o resultado vira snapshot válido da C1 (total = soma das linhas; regras listadas) e replay', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]));
    const taxInput = input({ operation: operation({ ipi: { cst: '50', useTipi: true } }) });
    const result = await calculate(taxInput, deps);
    const totalCents = result.items.flatMap((entry) => entry.taxes).reduce((sum, tax) => sum + tax.amountCents, 0);
    const snapshotInput = { tenantId: TENANT, companyId: COMPANY, establishmentId: ESTABLISHMENT, input: taxInput, factDate: taxInput.factDate,
      knownAt: taxInput.knownAt, engineVersion: result.engineVersion, roundingRule: result.roundingRule, rules: result.rules,
      result: { items: result.items, totals: result.totals }, totalCents, createdBy: 'user-SINTETICO' };
    expect(() => buildTaxCalculationSnapshot(snapshotInput)).not.toThrow();
    const repository = new InMemoryTaxCalculationRepository();
    const first = await repository.insert(null, snapshotInput);
    const again = await repository.insert(null, { ...snapshotInput, result: { items: (await calculate(taxInput, deps)).items, totals: result.totals } });
    expect(again).toEqual({ id: first.id, replay: true });
    expect(result.engineVersion).toBe('fiscal-engine:v1');
    expect(result.roundingRule).toBe('nbr5891-half-even-v1');
  });
});

describe('F4-C3: bi-temporal (sem relógio)', () => {
  it('nada de now(): factDate vem do insumo', async () => {
    const repository = ruleRepository([
      ['empresa.icms.sp.SINTETICO-a', { taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 170000, validTo: '2027-01-01' }],
      ['empresa.icms.sp.SINTETICO-b', { taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180000, validFrom: '2027-01-01' }],
    ]);
    // O relógio do processo está em outro ano: não pode mudar nada.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2031-06-15T12:00:00Z'));
    const deps = engine(repository, { clock: at('2027-01-10T00:00:00Z') });
    const december = await calculate(input({ factDate: '2026-12-31', operation: operation({ pisCofins: { cst: '07' } }) }), deps);
    const january = await calculate(input({ factDate: '2027-01-01', knownAt: at('2027-01-02T00:00:00Z'), operation: operation({ pisCofins: { cst: '07' } }) }), deps);
    expect(lineOf(december, 'icms')).toMatchObject({ ratePpm: 170000, ruleId: 'empresa.icms.sp.SINTETICO-a' });
    expect(lineOf(january, 'icms')).toMatchObject({ ratePpm: 180000, ruleId: 'empresa.icms.sp.SINTETICO-b' });
  });

  it('regra corrigida depois: recálculo com o knownAt antigo devolve o mesmo valor', async () => {
    const repository = ruleRepository([]);
    repository.record('empresa.icms.sp.SINTETICO', companyRule({ taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 170000 }), RECORDED_AT, OWNER);
    repository.record('empresa.icms.sp.SINTETICO', companyRule({ taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180000 }),
      at('2026-12-15T12:00:00Z'), OWNER);
    const deps = engine(repository);
    const taxInput = (knownAt: Date) => input({ knownAt, operation: operation({ icms: { cst: '20', baseReductionPpm: 333300 }, pisCofins: { cst: '07' } }) });
    const old = await calculate(taxInput(at('2026-12-10T15:00:00Z')), deps);
    expect(lineOf(old, 'icms')).toMatchObject({ amountCents: 11334, ruleVersion: 1 });
    const fresh = await calculate(taxInput(at('2026-12-16T09:00:00Z')), deps);
    expect(lineOf(fresh, 'icms')).toMatchObject({ amountCents: 12001, ruleVersion: 2 });
  });

  it('knownAt no futuro do relógio do resolvedor é recusado (TAX_KNOWN_AT_IN_FUTURE)', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]), { clock: at('2026-12-01T00:00:00Z') });
    await expect(calculate(input({ knownAt: KNOWN_AT }), deps)).rejects.toMatchObject({ code: 'TAX_KNOWN_AT_IN_FUTURE' });
  });
});

describe('F4-C3: perfil, regra de operação e insumo', () => {
  const deps = () => engine(ruleRepository([internalIcms('SP', 180000)]));

  it('regra de operação de outro modelo, finalidade ou fora de vigência → lacuna antes de calcular', async () => {
    expect(await gapsOf(input({ operation: operation({ documentType: 'nfse' }) }), deps()))
      .toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', message: expect.stringContaining('é de nfse') })]);
    expect(await gapsOf(input({ operation: operation({ documentType: 'cte' }) }), deps()))
      .toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING' })]);
    expect(await gapsOf(input({ purpose: 'devolucao' }), deps()))
      .toEqual([expect.objectContaining({ message: expect.stringContaining('finalidade normal') })]);
    expect(await gapsOf(input({ operation: operation({ validTo: '2026-06-01' }) }), deps()))
      .toEqual([expect.objectContaining({ message: expect.stringContaining('não vale na data do fato') })]);
    expect(await gapsOf(input({ emitter: { profile: profile({ validFrom: '2027-01-01' }) } }), deps()))
      .toEqual([expect.objectContaining({ message: expect.stringContaining('perfil fiscal') })]);
  });

  it('devolução avisa para conferir a nota original; NFC-e calcula como NF-e', async () => {
    const devolucao = await calculate(input({ purpose: 'devolucao', operation: operation({ purpose: 'devolucao', cfopInternal: '1202' }) }), deps());
    expect(devolucao.warnings.join(' ')).toContain('Devolução');
    const nfce = await calculate(input({ documentType: 'nfce', recipient: { kind: 'pf', icmsTaxpayer: '9', finalConsumer: true },
      operation: operation({ documentType: 'nfce' }) }), deps());
    expect(lineOf(nfce, 'icms')).toMatchObject({ amountCents: 18000 });
  });

  it.each([
    ['modelo', { documentType: 'cte' }],
    ['data', { factDate: '2026-02-30' }],
    ['knownAt', { knownAt: new Date('x') }],
    ['emitente', { emitter: { uf: 'XX' } }],
    ['perfil de outro estabelecimento', { emitter: { profile: profile({ establishmentId: '1c8d3e2f-7a5b-4c4d-9e3f-2a1b0c9d8e7f' }) } }],
    ['destinatário', { recipient: { icmsTaxpayer: '3' } }],
    ['exterior sem EX', { recipient: { kind: 'exterior' } }],
    ['cabeçalho', { header: { freightCents: -1 } }],
    ['município do ISS', { header: { serviceCityIbge: '123' } }],
    ['sem itens', { items: [] }],
    ['item repetido', { items: [item(), item()] }],
    ['preço', { items: [item({ unitCents: 1.5 })] }],
    ['NCM fora do formato', { items: [item({ ncm: '2203.00.00' })] }],
    ['origem', { items: [item({ origin: 9 })] }],
    ['quantidade', { items: [item({ quantity: '1.23456' })] }],
    ['valor zero', { items: [item({ quantity: '0' })] }],
    ['desconto maior', { items: [item({ discountCents: 200000 })] }],
    ['retenção na NF-e', { header: { withholding: { federal: 'nenhuma', irrf: false, inss: true } } }],
    ['A-05: itens 100% descontados com frete no cabeçalho', { header: { freightCents: 1000 }, items: [item({ discountCents: 100000 })] }],
  ])('insumo inválido (%s) → TAX_CALCULATION_INPUT_INVALID (400)', async (_label, overrides) => {
    await expect(calculateTaxes(input(overrides as Parameters<typeof input>[0]), deps())).rejects.toMatchObject({ code: 'TAX_CALCULATION_INPUT_INVALID', statusCode: 400 });
  });

  it('descontos do item e do cabeçalho que passam do valor → inválido', async () => {
    await expect(calculateTaxes(input({ header: { discountCents: 160000 }, items: [item({ discountCents: 50000 }), item({ itemId: 'b', discountCents: 0 })] }), deps()))
      .rejects.toMatchObject({ code: 'TAX_CALCULATION_INPUT_INVALID' });
  });

  it('sem dependências → inválido; a recusa junta todas as lacunas e diz quantas', async () => {
    await expect(calculateTaxes(input(), {} as TaxEngineDependencies)).rejects.toMatchObject({ code: 'TAX_CALCULATION_INPUT_INVALID' });
    const error = await calculateTaxes(input({ items: [item({ itemId: 'a', ncm: null }), item({ itemId: 'b', ncm: null })] }), deps()).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'TAX_CALCULATION_GAPS', statusCode: 422, expose: true });
    expect((error as Error).message).toContain('2 pendência(s)');
  });
});

describe('F4-C3: ponto de extensão (C4: IBS/CBS/IS)', () => {
  it('a extensão recebe as bases e as linhas do regime atual e acrescenta linhas, regras, avisos e lacunas', async () => {
    const seen: number[] = [];
    const base = engine(ruleRepository([internalIcms('SP', 180000)]));
    const extension = async (context: Parameters<NonNullable<TaxEngineDependencies['extraItemTaxes']>[number]>[0]): Promise<ExtraItemTaxesResult> => {
      seen.push(context.netCents);
      expect(context.lines.map((tax) => tax.taxKind)).toContain('icms');
      return {
        lines: [{ taxKind: 'cbs', cst: '000', baseCents: context.netCents, ratePpm: 9000, amountCents: 900, ruleId: 'extensao.SINTETICO', ruleVersion: 1,
          informative: true, withheld: false }],
        rules: [{ id: 'extensao.SINTETICO', version: 1 }], gaps: [], warnings: ['aviso SINTETICO da extensão'],
      };
    };
    const result = await calculate(input(), { ...base, extraItemTaxes: [extension] });
    expect(seen).toEqual([100000]);
    expect(lineOf(result, 'cbs')).toMatchObject({ amountCents: 900, informative: true });
    expect(result.totals.cbs.amountCents).toBe(900);
    expect(result.totals.documentCents).toBe(100000);
    expect(result.rules).toContainEqual({ id: 'extensao.SINTETICO', version: 1 });
    expect(result.items[0]!.warnings).toContain('aviso SINTETICO da extensão');
    const failing = async (): Promise<ExtraItemTaxesResult> => ({ lines: [], rules: [], warnings: [],
      gaps: [{ code: 'TAX_RULE_PENDING_OFFICIAL_SOURCE', itemId: 'item-1', taxKind: 'cbs', message: 'SINTETICO pendente' }] });
    expect(await gapsOf(input(), { ...base, extraItemTaxes: [failing] })).toEqual([expect.objectContaining({ taxKind: 'cbs' })]);
  });
});

describe('F4-C3: fontes oficiais das regras do regime atual', () => {
  const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

  it('catálogo: PIS cumulativo oficial (Lei 9.715), interestaduais da RSF 22/1989 (12% e 126 pares de 7%), DIFAL pendente, retenções', () => {
    const rules = nationalRuleEntries() as unknown as Array<Record<string, unknown> & { id: string; taxKind: string; source: { status: string; act: string; article: string | null };
      match: Record<string, string>; ratePpm: number | null }>;
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    expect(byId.get('nacional.pis.cumulativo.lucro-presumido')!.source).toMatchObject({ status: 'oficial', act: expect.stringContaining('9.715') });
    expect(byId.get('nacional.icms.interestadual.geral')!.source).toMatchObject({ status: 'oficial', act: expect.stringContaining('Senado Federal nº 22') });
    const seven = rules.filter((rule) => rule.id.startsWith('nacional.icms.interestadual.7.'));
    expect(seven).toHaveLength(126);
    expect(new Set(seven.map((rule) => rule.match.ufOrigin))).toEqual(new Set(['MG', 'PR', 'RJ', 'RS', 'SC', 'SP']));
    expect(seven.every((rule) => rule.source.article?.includes('parágrafo único, II'))).toBe(true);
    expect(seven.some((rule) => rule.match.ufDestination === 'ES')).toBe(true);
    expect(byId.get('nacional.icms-difal.nao-contribuinte')!.source.status).toBe('pendente_fonte');
    for (const id of ['nacional.pis-retido.lei-10833', 'nacional.cofins-retida.lei-10833', 'nacional.csll-retida.lei-10833', 'nacional.irrf.servicos-profissionais',
      'nacional.inss.cessao-mao-de-obra']) {
      expect(byId.get(id)!.source.status).toBe('oficial');
    }
    // A RSF 13/2012 (4%, importados) não vira regra geral: só a recusa da interestadual com item importado a cita.
    expect(rules.some((rule) => rule.source.act.includes('13/2012'))).toBe(false);
  });

  it('o loader aceita o catálogo nacional (originais sintéticos), recusa sem o arquivo guardado e as dispensas citam o hash do catálogo', async () => {
    const stub = await stubCatalog([NATIONAL_RULES_PATH]);
    try {
      const file = await readNationalTaxRulesFile(stub.paths[0]!, { originalsDirectory: stub.originalsDirectory });
      expect(file.rules.some((rule) => rule.id === 'nacional.icms.interestadual.geral')).toBe(true);
      // Nunca entra regra oficial sem o arquivo guardado.
      await expect(readNationalTaxRulesFile(stub.paths[0]!, { originalsDirectory: stub.emptyDirectory }))
        .rejects.toMatchObject({ code: 'TAX_RULE_SOURCE_HASH_MISMATCH' });
    } finally {
      await stub.cleanup();
    }
    // O hash de cada dispensa de retenção é o do arquivo oficial que o catálogo registra para a mesma fonte.
    const entries = nationalRuleEntries() as unknown as Array<{ id: string; documentFile: string | null; source: { documentSha256: string } }>;
    for (const waiver of Object.values(WITHHOLDING_WAIVERS) as Array<{ documentFile?: string; documentRuleId?: string; documentSha256: string }>) {
      const documentFile = waiver.documentFile ?? entries.find((rule) => rule.id === waiver.documentRuleId)!.documentFile!;
      const registered = new Set(entries.filter((rule) => rule.documentFile === documentFile).map((rule) => rule.source.documentSha256));
      // Arquivo que nenhuma regra do catálogo registra (ex.: IN RFB 1.234/2012): só a conferência com os originais cobre.
      if (registered.size > 0) expect([...registered], documentFile).toEqual([waiver.documentSha256]);
    }
  });

  it.skipIf(!ORIGINALS_DIR)('com os originais completos (DZ23_ORIGINAIS_DIR): hash de cada regra oficial, das dispensas e das citações do código', async () => {
    const originals = ORIGINALS_DIR!;
    const file = await readNationalTaxRulesFile(NATIONAL_RULES_PATH, { originalsDirectory: originals });
    expect(file.rules.some((rule) => rule.id === 'nacional.icms.interestadual.geral')).toBe(true);
    for (const waiver of Object.values(WITHHOLDING_WAIVERS) as Array<{ documentFile?: string; documentRuleId?: string; documentSha256: string }>) {
      const documentFile = waiver.documentFile ?? (nationalRuleEntries().find((rule) => rule.id === waiver.documentRuleId)!.documentFile as string);
      expect(sha(join(originals, ...documentFile.split('/')))).toBe(waiver.documentSha256);
    }
    // Citações do código (ICMS/ST/DIFAL/ISS e RSF 13/2012): os arquivos estão guardados com o hash citado.
    expect(sha(join(originals, 'regras-fiscais', 'senado-rsf-13-2012', 'rsf-13-2012-publicacao-original-15839317.html')))
      .toBe('356647a8458cb8d56bb78e803ea0f3aa67e955da24faf3c60315dcbce1972d06');
    expect(sha(join(originals, 'regras-fiscais', 'planalto-lc-87-1996', 'lcp87.htm'))).toMatch(/^c49877ca/u);
    expect(sha(join(originals, 'regras-fiscais', 'planalto-lc-116-2003', 'lcp116.htm'))).toMatch(/^a1be84b2/u);
  });
});
