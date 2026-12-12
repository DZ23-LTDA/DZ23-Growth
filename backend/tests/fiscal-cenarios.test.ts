import { describe, expect, it } from 'vitest';

import { fiscalFactDate } from '../shared/src/fiscal-dates.js';
import { bindTaxRuleResolver, calculateTaxes, OFFICIAL_SOURCE_HOSTS, TaxCalculationError } from '../api/src/fiscal/tax-engine/index.js';
import { fiscalEngineDependencies } from '../api/src/fiscal/tax-engine/preview.service.js';
import {
  catalogEntry,
  catalogRepository,
  COMPANY,
  establishmentOf,
  loadScenarios,
  officialCodeLookup,
  OPERATION_ID,
  operationFor,
  profileFor,
  recordScenarioRules,
  resolverOf,
  TENANT,
} from './helpers/fiscal-cenarios.js';

import type { TaxCalculationInput, TaxCalculationResult } from '../api/src/fiscal/tax-engine/index.js';
import type { Scenario, ScenarioExpected, ScenarioLine } from './helpers/fiscal-cenarios.js';

/*
 * F4-C5 (REQ-F4-028, REQ-F4-092): cenários tributários como testes de tabela. Cada arquivo de
 * `tests/fixtures/fiscal-cenarios/*.SINTETICO.json` é um caso com fonte citada, regras (SINTETICO da empresa de teste ou
 * oficiais do catálogo, por id), insumo e o esperado calculado à mão (`evidencias/F04/C5/cenarios.md`). O motor roda
 * com as MESMAS dependências da prévia e da emissão (`fiscalEngineDependencies`: regime atual da C3 + IBS/CBS/IS da C4),
 * o catálogo nacional + reforma e as tabelas oficiais de códigos. Compara ao centavo; recusa compara as lacunas.
 */

const SCENARIOS = loadScenarios();
const PLAN_MINIMUM = 20;

const ORDER = ['ipi', 'icms', 'icms_st', 'icms_difal', 'fcp', 'iss', 'pis', 'cofins', 'pis_retido', 'cofins_retido', 'csll', 'irrf', 'inss', 'is', 'cbs', 'ibs_uf', 'ibs_mun'];
const byKind = (a: ScenarioLine, b: ScenarioLine) => ORDER.indexOf(a.tipo) - ORDER.indexOf(b.tipo);

function factDateOf(scenario: Scenario): string {
  if (scenario.entrada.factDate) return scenario.entrada.factDate;
  if (!scenario.entrada.emitidoEm) return '2026-12-10';
  return fiscalFactDate({ kind: scenario.entrada.documentType, issuedAt: new Date(scenario.entrada.emitidoEm.instante), timeZone: scenario.entrada.emitidoEm.fuso });
}

function inputOf(scenario: Scenario, options: { knownAt?: string; establishment?: 'matriz' | 'filial' } = {}): TaxCalculationInput {
  const establishmentId = establishmentOf(options.establishment ?? scenario.estabelecimento);
  const goods = scenario.entrada.documentType !== 'nfse';
  return {
    documentType: scenario.entrada.documentType,
    purpose: scenario.entrada.purpose ?? 'normal',
    factDate: factDateOf(scenario),
    knownAt: new Date(options.knownAt ?? scenario.entrada.knownAt),
    emitter: { establishmentId, ...scenario.entrada.emitter, profile: profileFor(establishmentId, scenario.perfil) },
    recipient: scenario.entrada.recipient,
    operation: operationFor(scenario.operacao),
    header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0, ...scenario.entrada.header } as TaxCalculationInput['header'],
    items: scenario.entrada.items.map((item) => ({
      description: 'Item SINTETICO', ncm: null, cest: null, origin: goods ? 0 : null, nbs: null, lc116: null, cclasstrib: null, indOp: null,
      quantity: '1', unitCents: 0, discountCents: 0, ...item,
    })) as TaxCalculationInput['items'],
  };
}

async function run(scenario: Scenario, options: { knownAt?: string; establishment?: 'matriz' | 'filial' } = {}): Promise<TaxCalculationResult> {
  const repository = catalogRepository();
  recordScenarioRules(repository, scenario.regras);
  const establishmentId = establishmentOf(options.establishment ?? scenario.estabelecimento);
  const resolve = bindTaxRuleResolver(resolverOf(repository, scenario.relogio), { tenantId: TENANT, companyId: COMPANY, establishmentId });
  const dependencies = fiscalEngineDependencies({ resolve, codes: officialCodeLookup() }, {
    selectiveTaxTrigger: () => scenario.reforma?.selectiveTaxTrigger ?? false,
    originalFactDate: scenario.reforma?.originalFactDate ?? null,
  });
  return calculateTaxes(inputOf(scenario, options), dependencies);
}

function linesOf(result: TaxCalculationResult): Array<{ itemId: string; cfop: string | null; impostos: ScenarioLine[] }> {
  return result.items.map((item) => ({
    itemId: item.itemId,
    cfop: item.cfop,
    impostos: item.taxes.map((tax) => ({
      tipo: tax.taxKind, cst: tax.cst, base: tax.baseCents, aliquotaPpm: tax.ratePpm, valor: tax.amountCents, informativo: tax.informative,
      retido: tax.withheld, regra: `${tax.ruleId === `operacao:${OPERATION_ID}` ? 'operacao' : tax.ruleId}@v${tax.ruleVersion}`,
    })).sort(byKind),
  }));
}

function compare(result: TaxCalculationResult, expected: ScenarioExpected): void {
  expect(linesOf(result)).toEqual(expected.itens.map((item) => ({ itemId: item.itemId, cfop: item.cfop, impostos: [...item.impostos].sort(byKind) })));
  for (const item of expected.itens) {
    if (item.rateio) {
      const got = result.items.find((entry) => entry.itemId === item.itemId)!.allocated;
      expect({ freightCents: got.freightCents, discountCents: got.discountCents }).toEqual(item.rateio);
    }
  }
  const kinds = new Set(result.items.flatMap((item) => item.taxes.map((tax) => tax.taxKind)));
  const totals = Object.fromEntries([...kinds].map((kind) => [kind, result.totals[kind].amountCents]));
  expect({
    produtos: result.totals.productsCents, documento: result.totals.documentCents, retido: result.totals.withheldCents,
    liquidoEsperado: result.totals.expectedNetCents, impostos: totals,
  }).toEqual(expected.totais);
  const warnings = [...result.warnings, ...result.items.flatMap((item) => item.warnings)].join(' | ');
  for (const fragment of expected.avisos ?? []) expect(warnings).toContain(fragment);
}

describe('F4-C5: os cenários estão completos e com fonte', () => {
  it(`há ao menos os ${PLAN_MINIMUM} cenários do plano, todos SINTETICO no nome e no conteúdo`, () => {
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(PLAN_MINIMUM);
    for (const scenario of SCENARIOS) {
      expect(scenario.arquivo).toMatch(/^\d{2}-[a-z0-9-]+\.SINTETICO\.json$/u);
      expect(scenario.rotulo).toBe('SINTETICO');
      expect(scenario.titulo.length).toBeGreaterThan(10);
      expect(scenario.porque.length, `${scenario.id}: falta o porquê`).toBeGreaterThan(20);
      expect(Boolean(scenario.esperado) !== Boolean(scenario.recusa), `${scenario.id}: esperado OU recusa`).toBe(true);
    }
    expect(new Set(SCENARIOS.map((scenario) => scenario.id)).size).toBe(SCENARIOS.length);
  });

  it('todo cenário cita fonte com ato e artigo; link só de domínio oficial (ou documento interno sem link)', () => {
    const official = new Set<string>([...OFFICIAL_SOURCE_HOSTS]);
    for (const scenario of SCENARIOS) {
      expect(scenario.fonte.length, `${scenario.id} sem fonte`).toBeGreaterThan(0);
      expect(scenario.fonte.some((source) => source.url.startsWith('https://')), `${scenario.id}: nenhuma fonte com link oficial`).toBe(true);
      for (const source of scenario.fonte) {
        expect(source.act.trim(), scenario.id).not.toBe('');
        expect(source.article.trim(), scenario.id).not.toBe('');
        if (source.url !== '') expect(official.has(new URL(source.url).host), `${scenario.id}: ${source.url}`).toBe(true);
      }
    }
  });

  it('regra oficial citada bate com a regra carregada (imposto e alíquota); regra da empresa é SINTETICO', () => {
    for (const scenario of SCENARIOS) {
      for (const rule of scenario.regras) {
        if (rule.oficial) {
          const loaded = catalogEntry(rule.id);
          expect(loaded.taxKind, `${scenario.id} ${rule.id}`).toBe(rule.taxKind);
          expect(loaded.ratePpm ?? null, `${scenario.id} ${rule.id}: alíquota diferente do catálogo`).toBe(rule.ratePpm ?? null);
        } else {
          expect(rule.sintetico, `${scenario.id} ${rule.id}`).toBe(true);
          expect(rule.id).toContain('SINTETICO');
        }
      }
    }
  });

  it('toda linha esperada de regra do catálogo usa uma regra listada no cenário', () => {
    for (const scenario of SCENARIOS) {
      const listed = new Set(scenario.regras.map((rule) => rule.id));
      const expectations = [scenario.esperado, ...(scenario.outrasConsultas ?? []).map((other) => other.esperado)].filter(Boolean) as ScenarioExpected[];
      for (const expected of expectations) {
        for (const line of expected.itens.flatMap((item) => item.impostos)) {
          const id = line.regra.replace(/@v\d+$/u, '');
          if (id === 'operacao' || id.startsWith('tipi:')) continue;
          expect(listed.has(id), `${scenario.id}: ${id} não está em regras`).toBe(true);
        }
      }
    }
  });
});

describe('F4-C5: cenários tributários ao centavo', () => {
  it.each(SCENARIOS.map((scenario) => [`${scenario.id} — ${scenario.titulo}`, scenario] as const))('%s', async (_name, scenario) => {
    if (scenario.esperado?.dataFato) expect(factDateOf(scenario)).toBe(scenario.esperado.dataFato);
    if (scenario.recusa) {
      let error: unknown;
      try {
        await run(scenario);
      } catch (caught) {
        error = caught;
      }
      expect(error, 'o cálculo devia recusar').toBeInstanceOf(TaxCalculationError);
      const gaps = (error as TaxCalculationError).gaps;
      expect((error as TaxCalculationError).code).toBe('TAX_CALCULATION_GAPS');
      expect(gaps.map((gap) => ({ code: gap.code, taxKind: gap.taxKind, itemId: gap.itemId })))
        .toEqual(scenario.recusa.map((gap) => ({ code: gap.code, taxKind: gap.taxKind, itemId: gap.itemId })));
      scenario.recusa.forEach((gap, index) => expect(gaps[index]!.message).toContain(gap.contem));
      return;
    }
    compare(await run(scenario), scenario.esperado!);
    for (const other of scenario.outrasConsultas ?? []) {
      compare(await run(scenario, { ...(other.knownAt ? { knownAt: other.knownAt } : {}), ...(other.estabelecimento ? { establishment: other.estabelecimento } : {}) }), other.esperado);
    }
  });
});
