import { describe, expect, it } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { createReformItemTaxes } from '../api/src/fiscal/tax-engine/reform-extension.js';
import { businessToday } from '../shared/src/business-date.js';
import { KNOWN_AT, loadRules, officialTableEntry, ruleById, SCOPE_SINTETICO, syncResolver } from './helpers/reforma-fixtures.js';

import type { FiscalCodeLookup, ItemTaxContext, ItemTaxLine } from '../api/src/fiscal/tax-engine/calculation.types.js';
import type { FiscalProfileVersion, OperationRule } from '../api/src/fiscal/profile/fiscal-profile.types.js';

/*
 * F4-C4: adaptador da Reforma ao ponto de extensão da C3 (`TaxEngineDependencies.extraItemTaxes`). Recebe o item já
 * com as linhas do regime atual, busca CST e cClassTrib na tabela oficial pela data do fato (lookup da B6), resolve as
 * regras com o resolvedor da C3 (pode ser assíncrono) e devolve linhas `cbs`, `ibs_uf`, `ibs_mun` e `is`. SINTETICO.
 */

const RULES = loadRules();
const resolveSync = syncResolver(RULES);
const resolve = async (query: Parameters<typeof resolveSync>[0]) => resolveSync(query);

const codes: FiscalCodeLookup = (type, code, factDate) => {
  if (type !== 'cclasstrib' && type !== 'cst_ibscbs') return { status: 'table_missing' };
  const entry = officialTableEntry(type, code);
  if (!entry) return { status: 'not_found' };
  if (!(entry.validFrom <= factDate && (entry.validTo === null || factDate < entry.validTo))) return { status: 'not_valid_on', validFrom: entry.validFrom, validTo: entry.validTo };
  return { status: 'valid', validFrom: entry.validFrom, validTo: entry.validTo, source: 'SINTETICO', sourceVersion: 'IT 2025.002 v1.71', attributes: entry.attributes };
};

const PROFILE: FiscalProfileVersion = {
  id: '00000000-0000-4000-8000-00000000c401', establishmentId: SCOPE_SINTETICO.establishmentId, regime: 'lucro_presumido', crt: '3',
  pisCofinsRegime: 'cumulativo', ibsCbsRegime: 'regular', issRetentionDefault: false, nfceCscConfigured: false, fiscalProviderOverride: null,
  emissionEnvironment: 'homologacao', validFrom: '2026-01-01', validTo: null, recordedAt: '2026-12-01T00:00:00.000Z', supersededAt: null,
  changedBy: 'usuario-SINTETICO', reason: 'SINTETICO',
};

const OPERATION: OperationRule = {
  id: '00000000-0000-4000-8000-00000000c402', version: 1, defaultKey: 'venda_producao_propria', name: 'Venda de produção própria (SINTETICO)',
  documentType: 'nfe', purpose: 'normal', cfopInternal: '5101', cfopInterstate: '6101', cfopExport: '7101', validFrom: '2026-01-01', validTo: null,
  validatedBy: null, recordedAt: '2026-12-01T00:00:00.000Z', supersededAt: null, changedBy: 'usuario-SINTETICO',
  icms: { cst: '00', csosn: null, ratePpm: null, baseReductionPpm: 0, cBenef: null }, ipi: { cst: null, useTipi: false }, pisCofins: { cst: '01' },
  iss: { lc116: null, ratePpm: null, retained: null, municipalTaxCode: null }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' },
};

const line = (taxKind: ItemTaxLine['taxKind'], amountCents: number, extra: Partial<ItemTaxLine> = {}): ItemTaxLine => ({
  taxKind, cst: null, baseCents: 0, ratePpm: 0, amountCents, ruleId: 'regra-SINTETICA', ruleVersion: 1, informative: false, withheld: false, ...extra,
});

function context(overrides: { factDate?: string; ncm?: string | null; cclasstrib?: string | null; lines?: ItemTaxLine[]; recipientUf?: string } = {}): ItemTaxContext {
  const recipientUf = overrides.recipientUf ?? 'GO';
  return {
    input: {
      documentType: 'nfe', purpose: 'normal', factDate: overrides.factDate ?? '2026-11-20', knownAt: KNOWN_AT,
      emitter: { establishmentId: SCOPE_SINTETICO.establishmentId, uf: 'GO', cityIbge: '5208707', profile: PROFILE },
      recipient: { kind: 'pj', uf: recipientUf, cityIbge: recipientUf === 'EX' ? null : '5208707', icmsTaxpayer: '1', finalConsumer: false },
      operation: OPERATION,
      header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
      items: [],
    },
    item: { itemId: 'item-1-SINTETICO', description: 'Produto SINTETICO', ncm: overrides.ncm === undefined ? '84713012' : overrides.ncm, cest: null, origin: 0,
      nbs: null, lc116: null, cclasstrib: overrides.cclasstrib === undefined ? '000001' : overrides.cclasstrib, indOp: null, quantity: '1.0000',
      unitCents: 100_000, discountCents: 0 },
    index: 0,
    netCents: 100_000,
    allocated: { freightCents: 1_000, insuranceCents: 0, otherCents: 0, discountCents: 0 },
    cfop: '5101',
    match: {},
    lines: overrides.lines ?? [line('icms', 12_000), line('pis', 650), line('cofins', 3_000), line('ipi', 5_000)],
  };
}

describe('F4-C4: Reforma no motor da C3 (ponto de extensão)', () => {
  it('2026: devolve CBS e IBS informativos com a base sem ICMS/PIS/COFINS (o IPI não entra) e a regra usada', async () => {
    const extension = createReformItemTaxes({ selectiveTaxTrigger: (ctx) => ctx.input.operation.defaultKey === 'venda_producao_propria' });
    const result = await extension(context(), { resolve, codes });
    expect(result.gaps).toEqual([]);
    const base = 100_000 + 1_000 - 12_000 - 650 - 3_000;
    const cbs = ruleById(RULES, 'nacional.cbs.ano-teste-2026');
    expect(result.lines.map((tax) => [tax.taxKind, tax.cst, tax.baseCents, tax.amountCents, tax.informative])).toEqual([
      ['cbs', '000', base, taxOf(base, cbs.ratePpm!), true],
      ['ibs_uf', '000', base, taxOf(base, ruleById(RULES, 'nacional.ibs-uf.ano-teste-2026').ratePpm!), true],
      ['ibs_mun', '000', base, 0, true],
    ]);
    expect(result.rules.map((rule) => rule.id)).toContain('nacional.cbs.ano-teste-2026');
    expect(Object.keys(result.lines[0]!).sort()).toEqual(['amountCents', 'baseCents', 'cst', 'informative', 'ratePpm', 'ruleId', 'ruleVersion', 'taxKind', 'withheld']);
  });

  it('2028 com CBS sem ato: lacuna TAX_RULE_PENDING_OFFICIAL_SOURCE no formato da C3', async () => {
    const extension = createReformItemTaxes({ selectiveTaxTrigger: () => false });
    const result = await extension(context({ factDate: '2028-03-15' }), { resolve, codes });
    expect(result.lines).toEqual([]);
    expect(result.gaps).toEqual([expect.objectContaining({ code: 'TAX_RULE_PENDING_OFFICIAL_SOURCE', itemId: 'item-1-SINTETICO', taxKind: 'cbs' })]);
    expect(result.gaps[0]!.message).toContain('o contador pode cadastrar a regra quando o ato sair');
  });

  it('FIX-O13 (item 8): virada do ano no fuso do estabelecimento (São Paulo) — 23h30 de 31/12/2026 usa a regra de 2026; 00h30 de 01/01/2027, a de 2027', async () => {
    // A data do fato da nota da venda é a data da VENDA (sale.issueDate), gravada pelo dia de São Paulo (`businessToday`, o
    // mesmo do PDV). 23h30 de 31/12/2026 em Brasília = 2027-01-01T02:30Z; 00h30 de 01/01/2027 = 2027-01-01T03:30Z.
    const beforeMidnight = businessToday(new Date('2027-01-01T02:30:00.000Z'));
    const afterMidnight = businessToday(new Date('2027-01-01T03:30:00.000Z'));
    expect([beforeMidnight, afterMidnight]).toEqual(['2026-12-31', '2027-01-01']);
    const extension = createReformItemTaxes({ selectiveTaxTrigger: () => false });
    const in2026 = await extension(context({ factDate: beforeMidnight }), { resolve, codes });
    expect(in2026.gaps).toEqual([]);
    expect(in2026.rules.map((rule) => rule.id)).toContain('nacional.cbs.ano-teste-2026');
    expect(in2026.lines.find((tax) => tax.taxKind === 'cbs')).toMatchObject({ ratePpm: ruleById(RULES, 'nacional.cbs.ano-teste-2026').ratePpm, informative: true });
    const in2027 = await extension(context({ factDate: afterMidnight }), { resolve, codes });
    expect(in2027.gaps).toEqual([]);
    expect(in2027.rules.map((rule) => rule.id)).toContain('nacional.cbs.referencia-2027');
    expect(in2027.lines.find((tax) => tax.taxKind === 'cbs')).toMatchObject({ ratePpm: 104_000, informative: false });
  });

  it('IS de bem mineral em 2027 entra antes e integra a base do IBS e da CBS (CF, art. 153, § 6º, IV)', async () => {
    const extension = createReformItemTaxes({ selectiveTaxTrigger: () => true });
    const result = await extension(context({ factDate: '2027-03-15', ncm: '27111100' }), { resolve, codes });
    expect(result.gaps).toEqual([]);
    // A MP deixa a alíquota deste mineral em zero: a linha do IS existe e a base do IBS e da CBS não muda (a soma com IS maior que zero está em tax-engine-ibs-cbs).
    expect(result.lines.map((tax) => [tax.taxKind, tax.amountCents > 0, tax.informative])).toEqual([['is', false, false], ['cbs', true, false], ['ibs_uf', true, false], ['ibs_mun', true, false]]);
    // O IS provisório aparece no aviso e não some calado.
    expect(result.warnings.join(' ')).toContain('provisória');
  });

  it('cClassTrib inexistente ou fora da vigência vira lacuna da tabela oficial; sem cClassTrib usa a da regra de operação', async () => {
    const extension = createReformItemTaxes({ selectiveTaxTrigger: () => false });
    const missing = await extension(context({ cclasstrib: '999999' }), { resolve, codes });
    expect(missing.gaps).toEqual([expect.objectContaining({ code: 'FISCAL_CODE_NOT_FOUND', itemId: 'item-1-SINTETICO' })]);
    const fromOperation = await extension(context({ cclasstrib: null }), { resolve, codes });
    expect(fromOperation.gaps).toEqual([]);
    expect(fromOperation.lines).toHaveLength(3);
  });

  it('sem gatilho do IS não cria; devolução sem a data da original vira TAX_SETUP_MISSING; tabela ausente ou fora da vigência vira lacuna', async () => {
    expect(() => createReformItemTaxes({} as Parameters<typeof createReformItemTaxes>[0])).toThrow(/selectiveTaxTrigger/u);
    const extension = createReformItemTaxes({ selectiveTaxTrigger: () => false });
    const devolucao = context();
    const semOriginal = await extension({ ...devolucao, input: { ...devolucao.input, purpose: 'devolucao' } }, { resolve, codes });
    expect(semOriginal.gaps).toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', itemId: 'item-1-SINTETICO' })]);

    const comOriginal = await createReformItemTaxes({ selectiveTaxTrigger: () => false, originalFactDate: () => '2026-11-01' })(
      { ...devolucao, input: { ...devolucao.input, purpose: 'devolucao', factDate: '2027-02-10' } }, { resolve, codes });
    expect(comOriginal.gaps).toEqual([]);
    expect(comOriginal.lines).toHaveLength(3);

    const semTabela: FiscalCodeLookup = () => ({ status: 'table_missing' });
    expect((await extension(context(), { resolve, codes: semTabela })).gaps[0]!.code).toBe('FISCAL_CODE_TABLE_MISSING');
    const foraDaVigencia: FiscalCodeLookup = () => ({ status: 'not_valid_on', validFrom: '2027-01-01', validTo: null });
    expect((await extension(context(), { resolve, codes: foraDaVigencia })).gaps[0]!.code).toBe('FISCAL_CODE_NOT_VALID_ON');
  });

  it('linha informativa do regime atual não sai da base; local da operação pode vir do integrador', async () => {
    const lines = [line('icms', 12_000, { informative: true }), line('pis', 650)];
    const extension = createReformItemTaxes({ selectiveTaxTrigger: () => false, operationPlace: () => ({ uf: 'SP', cityIbge: '3550308' }) });
    const result = await extension(context({ lines }), { resolve, codes });
    expect(result.lines[0]!.baseCents).toBe(100_000 + 1_000 - 650);
  });

  it('exportação sem local da operação no Brasil e com CST de imunidade não gera linha', async () => {
    const extension = createReformItemTaxes({ selectiveTaxTrigger: () => true });
    const result = await extension(context({ recipientUf: 'EX', cclasstrib: '410004' }), { resolve, codes });
    expect(result.gaps).toEqual([]);
    expect(result.lines).toEqual([]);
  });
});
