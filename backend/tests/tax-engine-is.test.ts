import { describe, expect, it } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { RULE_EFFECT_TAGS } from '../api/src/fiscal/tax-engine/ibs-cbs.js';
import { calculateSelectiveTax } from '../api/src/fiscal/tax-engine/selective-tax.js';
import { KNOWN_AT, loadRules, ruleById, syncResolver } from './helpers/reforma-fixtures.js';

import type { SelectiveTaxContext, SelectiveTaxItemInput } from '../api/src/fiscal/tax-engine/selective-tax.js';

/*
 * F4-C4 (REQ-F4-027): Imposto Seletivo. Incide sobre os bens do Anexo XVII da LC 214/2025 (art. 409), uma única vez,
 * no fato gerador do art. 412 (primeiro fornecimento, extração…), a partir de 2027 (ADCT, art. 126, I, b). As
 * alíquotas de 2027 só existem na MP 1.399/2026 (provisória, não convertida, efeitos desde 02/02/2027 — art. 19); o
 * DZ23 não modela TIPI × fator de conversão: essas regras ficam pendente_fonte e o cálculo recusa. Valores SINTETICOS.
 */

const RULES = loadRules();
const resolve = syncResolver(RULES);

/** Códigos do Anexo XVII da LC 214/2025 (texto compilado guardado pela K1), na forma de prefixo de NCM. */
const ANEXO_XVII_NCM = ['8703', '870421', '870431', '87044100', '87045100', '87046000', '87049000', '8802', '8903', '2401', '2402', '2403', '2404',
  '2203', '2204', '2205', '2206', '2208', '22021000', '2601', '27090010', '27111100', '27112100'];

function context(overrides: Partial<SelectiveTaxContext> = {}): SelectiveTaxContext {
  return {
    documentType: 'nfe',
    purpose: 'normal',
    factDate: '2027-03-15',
    originalFactDate: null,
    knownAt: KNOWN_AT,
    regime: 'lucro_real',
    ufOrigin: 'MG',
    ufDestination: 'SP',
    ...overrides,
  };
}

function item(overrides: Partial<SelectiveTaxItemInput> = {}): SelectiveTaxItemInput {
  return {
    itemId: 'item-is-SINTETICO',
    ncm: '22030000',
    nbs: null,
    selectiveTaxTrigger: true,
    valueCents: 50_000,
    freightCents: 0,
    insuranceCents: 0,
    otherCents: 0,
    discountCents: 0,
    excludedTaxesCents: {},
    ...overrides,
  };
}

function okResult(outcome: ReturnType<typeof calculateSelectiveTax>) {
  if (!outcome.ok) throw new Error(`esperava cálculo; veio ${outcome.code}: ${outcome.gaps.map((gap) => gap.missing).join(' | ')}`);
  return outcome.result;
}

describe('F4-C4: Imposto Seletivo (motor puro)', () => {
  it('IS só quando houver ato e produto na lista oficial', () => {
    // 2026: o IS ainda não é cobrado (ADCT, art. 126) — nenhuma regra vale e nada é calculado.
    const ano2026 = okResult(calculateSelectiveTax(context({ factDate: '2026-11-20' }), [item()], resolve));
    expect(ano2026.items[0]!.lines).toEqual([]);
    expect(ano2026.items[0]!.notes.join(' ')).toContain('Anexo XVII');

    // Produto fora do Anexo XVII: sem IS.
    const notebook = okResult(calculateSelectiveTax(context(), [item({ ncm: '84713012' })], resolve));
    expect(notebook.items[0]!.lines).toEqual([]);
    expect(notebook.items[0]!.ruleId).toBeNull();

    // Cerveja (2203) em 2027: a alíquota só existe na MP (TIPI × fator de conversão) e não está modelada → recusa.
    const cerveja = calculateSelectiveTax(context(), [item()], resolve);
    expect(cerveja.ok).toBe(false);
    if (!cerveja.ok) {
      expect(cerveja.code).toBe('TAX_RULE_PENDING_OFFICIAL_SOURCE');
      expect(cerveja.gaps[0]).toMatchObject({ taxKind: 'is', code: 'TAX_RULE_PENDING_OFFICIAL_SOURCE' });
      expect(cerveja.gaps[0]!.missing).toContain('MP 1.399/2026 (provisória, não convertida)');
      expect(cerveja.gaps[0]!.missing).toContain('o contador pode cadastrar a regra quando o ato sair');
    }

    // 8802.60.00 está fora do Anexo XVII (regra "não incide"); o resto da posição 8802 recusa.
    const excecao = okResult(calculateSelectiveTax(context(), [item({ ncm: '88026000' })], resolve));
    expect(excecao.items[0]!.lines).toEqual([]);
    expect(excecao.items[0]!.notes.join(' ')).toContain('Anexo XVII');
    expect(calculateSelectiveTax(context(), [item({ ncm: '88023000' })], resolve).ok).toBe(false);
  });

  it('regra do IS baseada em MP é provisória e vale só na vigência da MP', () => {
    const mineral = ruleById(RULES, 'nacional.is.bens-minerais.2601.mp-1399');
    expect(mineral.source.act).toContain('Medida Provisória nº 1.399');
    expect(mineral.source.article).toContain('art. 6º, III, a, 3');
    expect(mineral.scenarios).toContain(RULE_EFFECT_TAGS.provisional);
    expect([mineral.validFrom, mineral.validTo]).toEqual(['2027-03-01', '2028-01-01']); // início da cobrança (depois da MP, art. 19) e art. 6º (até 31/12/2027)

    const item2601 = item({ ncm: '26011100', valueCents: 80_000, excludedTaxesCents: { icms: 9_600 } });
    const result = okResult(calculateSelectiveTax(context(), [item2601], resolve));
    const [line] = result.items[0]!.lines;
    expect(line).toMatchObject({ taxKind: 'is', ratePpm: mineral.ratePpm, provisional: true, informative: false, withheld: false,
      ruleId: mineral.id, baseCents: 80_000 - 9_600 });
    expect(line!.amountCents).toBe(taxOf(80_000 - 9_600, mineral.ratePpm!));
    expect(result.items[0]!.notes.join(' ')).toContain('provisória');
    expect(result.totals.provisional).toBe(true);

    // Antes do início da cobrança: sem imposto. De 2028 em diante: sem alíquota em vigor → recusa.
    expect(okResult(calculateSelectiveTax(context({ factDate: '2027-02-28' }), [item2601], resolve)).items[0]!.lines).toEqual([]);
    expect(calculateSelectiveTax(context({ factDate: '2028-03-01' }), [item2601], resolve).ok).toBe(false);
  });

  it('revenda não é fato gerador do IS (incide uma única vez, LC 214, arts. 410 e 412) e exportação é imune', () => {
    const revenda = okResult(calculateSelectiveTax(context(), [item({ selectiveTaxTrigger: false })], resolve));
    expect(revenda.items[0]!.lines).toEqual([]);
    expect(revenda.items[0]!.notes.join(' ')).toContain('arts. 410 e 412');

    const exportacao = okResult(calculateSelectiveTax(context({ ufDestination: 'EX' }), [item()], resolve));
    expect(exportacao.items[0]!.lines).toEqual([]);
    expect(exportacao.items[0]!.notes.join(' ')).toContain('153');
  });

  it('todo código do Anexo XVII tem regra de IS desde 2027 (nunca fica sem cálculo calado)', () => {
    for (const prefix of ANEXO_XVII_NCM) {
      const ncm = prefix.padEnd(8, '0');
      for (const factDate of ['2027-03-01', '2027-06-01', '2028-06-01']) {
        const outcome = calculateSelectiveTax(context({ factDate }), [item({ ncm })], resolve);
        // Ou calcula por uma regra nacional do IS, ou recusa dizendo o que falta; nunca "sem regra, sem IS".
        if (outcome.ok) expect(outcome.result.items[0]!.ruleId, `${ncm} em ${factDate}`).toMatch(/^nacional\.is\./u);
        else expect(outcome.gaps.map((gap) => gap.code), `${ncm} em ${factDate}`).toEqual(['TAX_RULE_PENDING_OFFICIAL_SOURCE']);
      }
    }
  });

  it('base do IS: produto + frete + seguro + outras − desconto − ICMS/DIFAL/FCP/ISS/PIS/COFINS (NT 2025.002 UB05/UB06)', () => {
    const result = okResult(calculateSelectiveTax(context(), [item({ ncm: '27111100', valueCents: 100_000, freightCents: 2_000, insuranceCents: 300,
      otherCents: 200, discountCents: 1_000, excludedTaxesCents: { icms: 12_000, fcp: 1_000, pis: 650, cofins: 3_000 } })], resolve));
    expect(result.items[0]!.lines[0]!.baseCents).toBe(100_000 + 2_000 + 300 + 200 - 1_000 - 12_000 - 1_000 - 650 - 3_000);
    expect(result.totals.is.amountCents).toBe(result.items[0]!.lines[0]!.amountCents);
  });

  it('empate, fonte fora da lista, devolução e ajuste', () => {
    const mineral = ruleById(RULES, 'nacional.is.bens-minerais.2601.mp-1399');
    const tie = calculateSelectiveTax(context(), [item({ ncm: '26011100' })], syncResolver([...RULES, { ...mineral, id: 'nacional.is.empate-SINTETICO' }]));
    expect(tie.ok).toBe(false);
    if (!tie.ok) expect(tie.code).toBe('TAX_RULE_AMBIGUOUS');

    const fora = { ...mineral, source: { ...mineral.source, url: 'https://blog-SINTETICO.com.br/is' } };
    const naoOficial = calculateSelectiveTax(context(), [item({ ncm: '26011100' })], syncResolver([...RULES.filter((rule) => rule.id !== mineral.id), fora]));
    expect(naoOficial.ok).toBe(false);
    if (!naoOficial.ok) expect(naoOficial.code).toBe('REFORM_RULE_SOURCE_NOT_OFFICIAL');

    const devolucao = okResult(calculateSelectiveTax(context({ purpose: 'devolucao', factDate: '2028-02-01', originalFactDate: '2027-06-01' }),
      [item({ ncm: '26011100' })], resolve));
    expect(devolucao.rulesFactDate).toBe('2027-06-01');
    expect(devolucao.items[0]!.ruleId).toBe(mineral.id);

    // NBS, CFOP e regra de operação entram nos critérios (serviço sem regra de IS → sem IS).
    const servico = okResult(calculateSelectiveTax(context({ operationId: 'venda_producao_propria' }), [item({ ncm: null, nbs: '101011100', cfop: '5101' })], resolve));
    expect(servico.items[0]!.ruleId).toBeNull();

    const ajuste = calculateSelectiveTax(context({ purpose: 'ajuste' }), [item()], resolve);
    expect(ajuste.ok).toBe(false);
    if (!ajuste.ok) expect(ajuste.code).toBe('REFORM_PURPOSE_NOT_SUPPORTED');
  });

  it.each([
    ['itemId', { itemId: '' }],
    ['NCM', { ncm: '2203' }],
    ['NBS', { nbs: 'abc' }],
  ])('item inválido (%s) lança REFORM_INPUT_INVALID', (_name, overrides) => {
    expect(() => calculateSelectiveTax(context(), [{ ...item(), ...overrides }], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
  });

  it('lista vazia, item repetido e resolvedor ausente lançam REFORM_INPUT_INVALID', () => {
    expect(() => calculateSelectiveTax(context(), [], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
    expect(() => calculateSelectiveTax(context(), [item(), item()], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
    expect(() => calculateSelectiveTax(context(), [item()], undefined as unknown as typeof resolve)).toThrow(/REFORM_INPUT_INVALID/u);
    expect(() => calculateSelectiveTax(context(), [null as unknown as SelectiveTaxItemInput], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
  });

  it('insumo inválido lança REFORM_INPUT_INVALID (gatilho do IS é obrigatório)', () => {
    const semGatilho = { ...item() } as Partial<SelectiveTaxItemInput>;
    delete semGatilho.selectiveTaxTrigger;
    expect(() => calculateSelectiveTax(context(), [semGatilho as SelectiveTaxItemInput], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
    expect(() => calculateSelectiveTax(context(), [item({ valueCents: -1 })], resolve)).toThrow(/REFORM_INPUT_INVALID/u);
  });
});
