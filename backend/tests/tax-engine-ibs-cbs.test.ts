import { describe, expect, it } from 'vitest';

import { fiscalFactDate } from '../shared/src/fiscal-dates.js';
import { PPM, taxOf } from '../shared/src/fiscal-math.js';
import { divideRoundHalfEven } from '../shared/src/rounding.js';
import {
  calculateIbsCbs,
  IBS_CBS_BASE_EXCLUDED_TAX_KINDS,
  ReformTaxError,
  RULE_EFFECT_TAGS,
  ruleEffect,
} from '../api/src/fiscal/tax-engine/ibs-cbs.js';
import { KNOWN_AT, loadRules, officialClassification, ruleById, SCOPE_SINTETICO, syncResolver } from './helpers/reforma-fixtures.js';

import type { IbsCbsItemInput, ReformContext } from '../api/src/fiscal/tax-engine/ibs-cbs.js';
import type { TaxRule } from '../api/src/fiscal/tax-rules/index.js';

/*
 * F4-C4 (REQ-F4-027): IBS e CBS de 2026–2027 pela LC 214/2025 e pela NT 2025.002 v1.61. As alíquotas vêm SEMPRE da
 * regra carregada de `data/regras-fiscais/reforma.json`; o teste confere o artigo citado pela regra. Empresa e valores
 * SINTETICOS.
 */

const RULES = loadRules();
const resolve = syncResolver(RULES);

const CBS_2026 = ruleById(RULES, 'nacional.cbs.ano-teste-2026');
const IBS_UF_2026 = ruleById(RULES, 'nacional.ibs-uf.ano-teste-2026');
const IBS_MUN_2026 = ruleById(RULES, 'nacional.ibs-mun.ano-teste-2026');
const IBS_UF_2027 = ruleById(RULES, 'nacional.ibs-uf.transicao-2027-2028');
const IBS_MUN_2027 = ruleById(RULES, 'nacional.ibs-mun.transicao-2027-2028');

/** Alíquota efetiva da NT 2025.002 (UB28-10): pAliqEfet = pIBSUF × (1 − pRedAliq/100), 4 casas, NBR 5891. */
const effective = (ratePpm: number, reductionPpm: number) => Number(divideRoundHalfEven(BigInt(ratePpm) * BigInt(PPM - reductionPpm), BigInt(PPM)));

function context(overrides: Partial<ReformContext> = {}): ReformContext {
  return {
    documentType: 'nfe',
    purpose: 'normal',
    factDate: '2026-11-20',
    originalFactDate: null,
    knownAt: KNOWN_AT,
    regime: 'lucro_presumido',
    ufOrigin: 'GO',
    ufDestination: 'GO',
    operationPlace: { uf: 'GO', cityIbge: '5208707' },
    ...overrides,
  };
}

function item(overrides: Partial<IbsCbsItemInput> = {}): IbsCbsItemInput {
  return {
    itemId: 'item-1-SINTETICO',
    ncm: '84713012',
    nbs: null,
    valueCents: 100_000,
    freightCents: 0,
    insuranceCents: 0,
    otherCents: 0,
    discountCents: 0,
    excludedTaxesCents: {},
    selectiveTaxCents: 0,
    classification: officialClassification('000001'),
    ...overrides,
  };
}

function okResult(outcome: ReturnType<typeof calculateIbsCbs>) {
  if (!outcome.ok) throw new Error(`esperava cálculo; veio ${outcome.code}: ${outcome.gaps.map((gap) => gap.missing).join(' | ')}`);
  return outcome.result;
}

describe('F4-C4: IBS e CBS do ano-teste e da transição (motor puro)', () => {
  it('2026: destaca CBS e IBS do ano-teste com as alíquotas do artigo citado', () => {
    // As regras citam o artigo da LC 214/2025 (texto conferido em f4-regras-reforma-fontes.test.ts).
    expect(CBS_2026.source.article).toMatch(/^art\. 346\b/u);
    expect(IBS_UF_2026.source.article).toMatch(/^art\. 343\b/u);
    expect(IBS_MUN_2026.source.article).toMatch(/UB37-20/u);

    const result = okResult(calculateIbsCbs(context(), [item()], resolve));
    const [line] = result.items;
    expect(line!.baseCents).toBe(100_000);
    expect(line!.cstIbsCbs).toBe('000');
    expect(line!.cclasstrib).toBe('000001');
    expect(line!.lines.map((tax) => [tax.taxKind, tax.ratePpm, tax.amountCents, tax.informative, tax.withheld])).toEqual([
      ['cbs', CBS_2026.ratePpm, taxOf(100_000, CBS_2026.ratePpm!), true, false],
      ['ibs_uf', IBS_UF_2026.ratePpm, taxOf(100_000, IBS_UF_2026.ratePpm!), true, false],
      ['ibs_mun', IBS_MUN_2026.ratePpm, taxOf(100_000, IBS_MUN_2026.ratePpm!), true, false],
    ]);
    expect(line!.lines.map((tax) => `${tax.ruleId}@v${tax.ruleVersion}`)).toEqual([
      'nacional.cbs.ano-teste-2026@v1', 'nacional.ibs-uf.ano-teste-2026@v1', 'nacional.ibs-mun.ano-teste-2026@v1',
    ]);
    expect(line!.lines[0]!.source.article).toBe(CBS_2026.source.article);
    // Ano-teste: destaque sem recolhimento (art. 348, § 1º) — nada entra como cobrado.
    expect(result.totals.chargedCents).toBe(0);
    expect(result.totals.informativeCents).toBe(taxOf(100_000, CBS_2026.ratePpm!) + taxOf(100_000, IBS_UF_2026.ratePpm!));
    expect(result.totals.ibsCents).toBe(result.totals.ibs_uf.amountCents + result.totals.ibs_mun.amountCents);
    expect(result.rulesFactDate).toBe('2026-11-20');
  });

  it('redução da cClassTrib aplicada (pRedAliq da tabela oficial → alíquota efetiva, NT 2025.002 UB27/UB28)', () => {
    const classification = officialClassification('200034'); // alimentos do Anexo VII da LC 214: redução de 60%
    expect(classification.cst.code).toBe('200');
    const reductionCbs = Number(classification.cclasstrib.attributes.p_red_cbs) * 10_000;
    const reductionIbs = Number(classification.cclasstrib.attributes.p_red_ibs) * 10_000;
    expect(reductionCbs).toBeGreaterThan(0);

    const result = okResult(calculateIbsCbs(context(), [item({ classification, valueCents: 123_457 })], resolve));
    const lines = result.items[0]!.lines;
    const cbs = lines.find((tax) => tax.taxKind === 'cbs')!;
    const ibsUf = lines.find((tax) => tax.taxKind === 'ibs_uf')!;
    expect(cbs.nominalRatePpm).toBe(CBS_2026.ratePpm);
    expect(cbs.rateReductionPpm).toBe(reductionCbs);
    expect(cbs.ratePpm).toBe(effective(CBS_2026.ratePpm!, reductionCbs));
    expect(cbs.amountCents).toBe(taxOf(123_457, cbs.ratePpm));
    expect(ibsUf.ratePpm).toBe(effective(IBS_UF_2026.ratePpm!, reductionIbs));
    expect(ibsUf.amountCents).toBe(taxOf(123_457, ibsUf.ratePpm));
    expect(cbs.cst).toBe('200');
  });

  it('fato gerador em 2028 sem ato publicado recusa com pendente_fonte', () => {
    const outcome = calculateIbsCbs(context({ factDate: '2028-03-15', regime: 'lucro_real' }), [item()], resolve);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('TAX_RULE_PENDING_OFFICIAL_SOURCE');
    expect(outcome.statusCode).toBe(422);
    expect(outcome.gaps).toHaveLength(1);
    const [gap] = outcome.gaps;
    expect(gap).toMatchObject({ itemId: 'item-1-SINTETICO', taxKind: 'cbs', code: 'TAX_RULE_PENDING_OFFICIAL_SOURCE' });
    expect(gap!.missing).toContain('A alíquota oficial ainda não foi publicada');
    expect(gap!.missing).toContain('o contador pode cadastrar a regra quando o ato sair');
    expect(gap!.missing).toContain('nacional.cbs.referencia-desde-2028');
    expect(outcome.message).toContain('A alíquota oficial ainda não foi publicada');
  });

  it('ao sair o ato basta carregar a regra: 2027 calcula a CBS da regra nova e cobra o IBS do art. 344', () => {
    // Regra SINTETICA de empresa (configurada_empresa) no lugar da resolução do Senado: prova que nada no código muda.
    const cbsSintetica: TaxRule = {
      id: 'empresa.cbs.SINTETICO', version: 1, taxKind: 'cbs', scope: { kind: 'empresa', companyId: SCOPE_SINTETICO.companyId }, match: {},
      ratePpm: 87_000, baseReductionPpm: 0, mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null, validFrom: '2027-03-01', validTo: '2028-01-01',
      recordedAt: '2026-12-10T12:00:00.000Z', supersededAt: null, scenarios: [], notes: 'SINTETICO: configuração de teste, não é lei.',
      source: { act: 'Configuração SINTETICA da empresa de teste', url: '', article: null, publishedOn: null, capturedOn: '2026-12-10',
        documentSha256: '', status: 'configurada_empresa', validatedBy: null },
    };
    const result = okResult(calculateIbsCbs(context({ factDate: '2027-03-15', regime: 'lucro_real' }), [item()],
      syncResolver([...RULES, cbsSintetica])));
    const lines = result.items[0]!.lines;
    expect(IBS_UF_2027.source.article).toMatch(/^art\. 344\b/u);
    expect(lines.map((tax) => [tax.taxKind, tax.ratePpm, tax.informative, tax.ruleId])).toEqual([
      ['cbs', 87_000, false, 'empresa.cbs.SINTETICO'],
      ['ibs_uf', IBS_UF_2027.ratePpm, false, 'nacional.ibs-uf.transicao-2027-2028'],
      ['ibs_mun', IBS_MUN_2027.ratePpm, false, 'nacional.ibs-mun.transicao-2027-2028'],
    ]);
    expect(result.totals.informativeCents).toBe(0);
    expect(result.totals.chargedCents).toBe(lines.reduce((sum, tax) => sum + tax.amountCents, 0));
  });

  it('fato gerador em 28/02/2027 23:30 no fuso do estabelecimento usa a regra do teste', () => {
    const issuedAt = new Date('2027-03-01T02:30:00.000Z'); // 28/02/2027 23:30 em America/Sao_Paulo (UTC−3)
    const factDate = fiscalFactDate({ kind: 'nfe', issuedAt, timeZone: 'America/Sao_Paulo' });
    expect(factDate).toBe('2027-02-28');
    const result = okResult(calculateIbsCbs(context({ factDate }), [item()], resolve));
    expect(result.items[0]!.lines.map((tax) => tax.ruleId)).toEqual(['nacional.cbs.teste-2027', 'nacional.ibs-uf.teste-2027', 'nacional.ibs-mun.teste-2027']);
    expect(result.items[0]!.lines.every((tax) => tax.informative)).toBe(true);

    // O mesmo instante pelo "dia" de UTC cairia em março (CBS cobrada): por isso a data vem do fuso do estabelecimento.
    const utcDay = issuedAt.toISOString().slice(0, 10);
    const charged = okResult(calculateIbsCbs(context({ factDate: utcDay }), [item()], resolve)).items[0]!.lines;
    expect(charged.map((tax) => [tax.ruleId, tax.informative])).toEqual([['nacional.cbs.referencia-2027', false], ['nacional.ibs-uf.transicao-2027-2028', false], ['nacional.ibs-mun.transicao-2027-2028', false]]);
  });

  it('Simples Nacional em 2026 não destaca IBS/CBS (LC 214, art. 348, III, c) e em 2027 segue sem valores; só o excesso de sublimite recusa', () => {
    for (const regime of ['simples_nacional', 'mei', 'simples_excesso_sublimite'] as const) {
      const result = okResult(calculateIbsCbs(context({ regime }), [item({ classification: null })], resolve));
      expect(result.items[0]!.lines).toEqual([]);
      expect(result.items[0]!.notes.join(' ')).toContain('art. 348, III, c');
      expect(result.totals.chargedCents + result.totals.informativeCents).toBe(0);

      const later = calculateIbsCbs(context({ regime, factDate: '2027-03-15' }), [item()], resolve);
      expect(later.ok).toBe(regime !== 'simples_excesso_sublimite');
      if (later.ok) expect(okResult(later).items[0]!.lines).toEqual([]);
      else expect(later.gaps.map((gap) => gap.code)).toEqual(Array(3).fill('TAX_RULE_PENDING_OFFICIAL_SOURCE'));
    }
  });

  it('base: soma frete, seguro e outras, tira desconto incondicional e ICMS/ISS/PIS/COFINS; IS integra a base (LC 214, art. 12)', () => {
    expect([...IBS_CBS_BASE_EXCLUDED_TAX_KINDS]).toEqual(['icms', 'icms_difal', 'fcp', 'iss', 'pis', 'cofins']);
    const result = okResult(calculateIbsCbs(context(), [item({
      valueCents: 100_000, freightCents: 1_000, insuranceCents: 500, otherCents: 250, discountCents: 2_000,
      excludedTaxesCents: { icms: 12_000, pis: 650, cofins: 3_000 }, selectiveTaxCents: 400,
    })], resolve));
    const expectedBase = 100_000 + 1_000 + 500 + 250 - 2_000 - 12_000 - 650 - 3_000 + 400;
    expect(result.items[0]!.baseCents).toBe(expectedBase);
    expect(result.items[0]!.lines[0]!.amountCents).toBe(taxOf(expectedBase, CBS_2026.ratePpm!));
  });

  it('total = soma dos itens, arredondado item a item pela NBR 5891', () => {
    // 500 centavos × 0,9% = 4,5 → empate → 4 (par). Dois itens: 8 (no total de R$ 10,00 daria 9 — proibido).
    const result = okResult(calculateIbsCbs(context(), [item({ itemId: 'a-SINTETICO', valueCents: 500 }), item({ itemId: 'b-SINTETICO', valueCents: 500 })], resolve));
    const perItem = taxOf(500, CBS_2026.ratePpm!);
    expect(result.items.map((entry) => entry.lines[0]!.amountCents)).toEqual([perItem, perItem]);
    expect(result.totals.cbs).toEqual({ baseCents: 1_000, amountCents: perItem * 2 });
    expect(result.totals.cbs.amountCents).not.toBe(taxOf(1_000, CBS_2026.ratePpm!));
  });

  it('CST sem destaque (isenção, imunidade, exportação) não gera linha; CST não suportado recusa com o motivo', () => {
    const exportacao = okResult(calculateIbsCbs(context({ ufDestination: 'EX', operationPlace: null }), [item({ classification: officialClassification('410004') })], resolve));
    expect(exportacao.items[0]!.lines).toEqual([]);
    expect(exportacao.items[0]!.notes.join(' ')).toContain('410');

    const diferimento = calculateIbsCbs(context(), [item({ classification: officialClassification('510001') })], resolve);
    expect(diferimento.ok).toBe(false);
    if (!diferimento.ok) {
      expect(diferimento.code).toBe('REFORM_CST_NOT_SUPPORTED');
      expect(diferimento.gaps[0]!.missing).toContain('510');
    }
  });

  it('cClassTrib que o modelo não aceita, de outro CST ou fora da vigência recusa', () => {
    const viaOnly = calculateIbsCbs(context(), [item({ classification: officialClassification('000002') })], resolve); // só NFS-e Via
    expect(viaOnly.ok).toBe(false);
    if (!viaOnly.ok) expect(viaOnly.gaps[0]!.code).toBe('REFORM_CCLASSTRIB_NOT_ALLOWED');

    const wrongParent = officialClassification('000001');
    const mixed = calculateIbsCbs(context(), [item({ classification: { cst: officialClassification('200034').cst, cclasstrib: wrongParent.cclasstrib } })], resolve);
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) expect(mixed.gaps[0]!.code).toBe('REFORM_CLASSIFICATION_INVALID');

    const expired = { ...wrongParent, cclasstrib: { ...wrongParent.cclasstrib, validTo: '2026-06-01' } };
    const outOfRange = calculateIbsCbs(context(), [item({ classification: expired })], resolve);
    expect(outOfRange.ok).toBe(false);
    if (!outOfRange.ok) expect(outOfRange.gaps[0]!.code).toBe('REFORM_CLASSIFICATION_INVALID');

    const missing = calculateIbsCbs(context(), [item({ classification: null })], resolve);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.gaps[0]!.code).toBe('REFORM_CLASSIFICATION_REQUIRED');
  });

  it('devolução usa a regra da data do fato da nota original; sem ela recusa', () => {
    const semOriginal = calculateIbsCbs(context({ purpose: 'devolucao', factDate: '2027-04-10' }), [item()], resolve);
    expect(semOriginal.ok).toBe(false);
    if (!semOriginal.ok) expect(semOriginal.code).toBe('REFORM_ORIGINAL_FACT_DATE_REQUIRED');

    const devolucao = okResult(calculateIbsCbs(context({ purpose: 'devolucao', factDate: '2027-04-10', originalFactDate: '2026-12-20' }), [item()], resolve));
    expect(devolucao.rulesFactDate).toBe('2026-12-20');
    expect(devolucao.items[0]!.lines[0]!.ruleId).toBe(CBS_2026.id);

    const ajuste = calculateIbsCbs(context({ purpose: 'ajuste' }), [item()], resolve);
    expect(ajuste.ok).toBe(false);
    if (!ajuste.ok) expect(ajuste.code).toBe('REFORM_PURPOSE_NOT_SUPPORTED');
  });

  it('o efeito da linha vem da regra (scenarios "efeito:*"); efeito desconhecido recusa', () => {
    expect(ruleEffect(CBS_2026)).toEqual({ informative: true, provisional: false });
    expect(CBS_2026.scenarios).toContain(RULE_EFFECT_TAGS.informative);
    expect(ruleEffect(IBS_UF_2027)).toEqual({ informative: false, provisional: false });
    expect(() => ruleEffect({ ...CBS_2026, scenarios: ['efeito:inventado'] })).toThrow(ReformTaxError);
    expect(() => ruleEffect({ ...CBS_2026, scenarios: ['efeito:inventado'] })).toThrow(/REFORM_RULE_EFFECT_INVALID/u);
  });

  it('regra com url fora da lista oficial é recusada no cálculo', () => {
    const fora: TaxRule = { ...CBS_2026, id: 'nacional.cbs.fora-SINTETICO', source: { ...CBS_2026.source, url: 'https://www.noticia-SINTETICA.com.br/cbs' } };
    const outcome = calculateIbsCbs(context(), [item()], syncResolver([fora, IBS_UF_2026, IBS_MUN_2026]));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('REFORM_RULE_SOURCE_NOT_OFFICIAL');
      expect(outcome.gaps[0]!.missing).toContain('www.noticia-sintetica.com.br'); // o host sai normalizado (minúsculo)
    }
  });

  it.each([
    ['modelo', { documentType: 'cte' }],
    ['finalidade', { purpose: 'outra' }],
    ['knownAt', { knownAt: new Date('x') }],
    ['regime', { regime: 'inventado' }],
    ['UF de origem EX', { ufOrigin: 'EX' }],
    ['UF de destino', { ufDestination: 'goias' }],
    ['data da nota original', { purpose: 'devolucao', originalFactDate: '2026-13-01' }],
    ['local ausente', { operationPlace: undefined }],
    ['local com UF errada', { operationPlace: { uf: 'EX', cityIbge: null } }],
    ['local com município errado', { operationPlace: { uf: 'GO', cityIbge: '52' } }],
  ])('contexto inválido (%s) lança REFORM_INPUT_INVALID', (_name, overrides) => {
    expect(() => calculateIbsCbs({ ...context(), ...overrides } as ReformContext, [item()], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
  });

  it.each([
    ['itemId', { itemId: 'com espaço' }],
    ['NCM', { ncm: '123' }],
    ['NBS', { nbs: '12' }],
    ['tributo que não sai da base', { excludedTaxesCents: { ipi: 10 } }],
    ['excludedTaxesCents não objeto', { excludedTaxesCents: [] }],
    ['IS negativo', { selectiveTaxCents: -1 }],
    ['classificação incompleta', { classification: { cst: { code: '000' }, cclasstrib: officialClassification('000001').cclasstrib } }],
  ])('item inválido (%s) lança REFORM_INPUT_INVALID', (_name, overrides) => {
    expect(() => calculateIbsCbs(context(), [{ ...item(), ...overrides } as IbsCbsItemInput], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
  });

  it('lista vazia, resolvedor ausente e tabela oficial com indicadores trocados', () => {
    expect(() => calculateIbsCbs(context(), [], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
    expect(() => calculateIbsCbs(context(), [item()], undefined as unknown as typeof resolve)).toThrow(/REFORM_INPUT_INVALID/u);
    const official = officialClassification('000001');
    const withAttributes = (cst: Record<string, string | number | boolean>, cclass: Record<string, string | number | boolean>) => item({ classification: {
      cst: { ...official.cst, attributes: { ...official.cst.attributes, ...cst } },
      cclasstrib: { ...official.cclasstrib, attributes: { ...official.cclasstrib.attributes, ...cclass } } } });
    const cases: Array<[IbsCbsItemInput, string]> = [
      [withAttributes({}, { p_red_cbs: 60 }), 'traz redução'],
      [withAttributes({}, { p_red_ibs: 'sessenta' }), 'percentual de redução'],
      [withAttributes({ grupo_ibscbs: false }, {}), 'não batem'],
      [item({ classification: { cst: { ...official.cst, code: '00' }, cclasstrib: official.cclasstrib } }), 'formato inválido'],
    ];
    for (const [input, text] of cases) {
      const outcome = calculateIbsCbs(context(), [input], resolve);
      expect(outcome.ok, text).toBe(false);
      if (!outcome.ok) expect(outcome.gaps[0]!.missing, text).toContain(text);
    }
    const isento = officialClassification('410004');
    const inconsistent = calculateIbsCbs(context(), [item({ classification: { ...isento, cst: { ...isento.cst, attributes: { ...isento.cst.attributes, grupo_ibscbs: true } } } })], resolve);
    expect(inconsistent.ok).toBe(false);
    const monofasica = calculateIbsCbs(context(), [withAttributes({}, { ind_g_mono_padrao: 1 })], resolve);
    expect(monofasica.ok).toBe(false);
    if (!monofasica.ok) expect(monofasica.gaps[0]!.missing).toContain('monofasia padrão');
  });

  it('empate de regras vira lacuna com os ids; nota complementar usa a data da original', () => {
    const empate = { ...CBS_2026, id: 'nacional.cbs.empate-SINTETICO' };
    const tie = calculateIbsCbs(context(), [item()], syncResolver([...RULES, empate]));
    expect(tie.ok).toBe(false);
    if (!tie.ok) {
      expect(tie.code).toBe('TAX_RULE_AMBIGUOUS');
      expect(tie.gaps[0]!.ruleIds).toContain('nacional.cbs.empate-SINTETICO@v1');
    }
    const complementar = okResult(calculateIbsCbs(context({ purpose: 'complementar', originalFactDate: '2026-10-01' }), [item()], resolve));
    expect(complementar.rulesFactDate).toBe('2026-10-01');
  });

  it('insumo inválido (centavos não inteiros, data torta, item repetido) lança REFORM_INPUT_INVALID', () => {
    expect(() => calculateIbsCbs(context(), [item({ valueCents: 10.5 })], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
    expect(() => calculateIbsCbs(context({ factDate: '2026-02-30' }), [item()], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
    expect(() => calculateIbsCbs(context(), [item(), item()], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
    expect(() => calculateIbsCbs(context(), [item({ excludedTaxesCents: { icms: 200_000 } })], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
  });
});
