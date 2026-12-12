import { describe, expect, it } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { calculateTelecomTaxes } from '../api/src/fiscal/tax-engine/telecom/index.js';
import { ANAPOLIS, FACT_DATE, GOIANIA, KNOWN_AT, MATRIZ, SAO_PAULO, catalogRate, internalRule, transportDeps, transportProfile, transportRepository } from './helpers/transport-tax-fixtures.js';
import { operationFor } from './helpers/fiscal-cenarios.js';
import { utilityCodes } from './helpers/utility-fixtures.js';

import type { TelecomTaxInput } from '../api/src/fiscal/tax-engine/telecom/index.js';
import type { UtilityTaxDependencies, UtilityTaxSuccess } from '../api/src/fiscal/tax-engine/utility/utility-tax.js';
import type { TaxGap } from '../api/src/fiscal/tax-engine/index.js';

/*
 * F4-M5 (REQ-F4-112): cálculo da NFCom — ICMS (alíquota interna da EMPRESA, SINTETICA), PIS/COFINS (C3), IBS/CBS (C4) e
 * FUST/FUNTTEL `pendente_fonte` (PEND-55). Alíquotas legais vêm do catálogo real (`catalogRate`), nunca escritas aqui.
 */
const GO_INTERNA = internalRule('GO', 170_000);
const NFCOM_OPERATION = () => operationFor({ name: 'Serviço de comunicação SINTETICO', documentType: 'nfcom', cfopInternal: '5307', cfopInterstate: null,
  cfopExport: null, icms: { cst: '00' }, pisCofins: { cst: '01' }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } });

function deps(rules: Array<[string, Record<string, unknown>]> = [GO_INTERNA]): UtilityTaxDependencies {
  return { ...transportDeps(transportRepository(rules)), codes: utilityCodes() };
}

function input(overrides: Partial<TelecomTaxInput> = {}): TelecomTaxInput {
  return {
    factDate: FACT_DATE, knownAt: KNOWN_AT,
    establishment: { id: MATRIZ, uf: 'GO', cityIbge: GOIANIA, profile: transportProfile() },
    consumer: { uf: 'GO', cityIbge: ANAPOLIS },
    operation: NFCOM_OPERATION(),
    items: [{ itemId: 'linha-1', valueCents: 10_000, cClass: '0801201', fustFunttel: false }],
    ...overrides,
  };
}

async function ok(value: TelecomTaxInput, dependencies = deps()): Promise<UtilityTaxSuccess> {
  const outcome = await calculateTelecomTaxes(value, dependencies);
  if (!outcome.ok) throw new Error(`esperava cálculo: ${outcome.gaps.map((gap) => gap.message).join(' | ')}`);
  return outcome;
}

async function gaps(value: TelecomTaxInput, dependencies = deps()): Promise<TaxGap[]> {
  const outcome = await calculateTelecomTaxes(value, dependencies);
  if (outcome.ok) throw new Error('esperava recusa');
  return outcome.gaps;
}

describe('F4-M5: impostos da NFCom', () => {
  it('NFCom interna GO→GO: ICMS00 com a alíquota da regra da empresa, PIS/COFINS do catálogo por item', async () => {
    const result = await ok(input());
    const item = result.items[0]!;
    expect(item.icms).toEqual({ ICMS00: { CST: '00', vBC_cents: 10_000, pICMS_ppm: 170_000, vICMS_cents: taxOf(10_000, 170_000) } });
    const pis = catalogRate('nacional.pis.cumulativo.lucro-presumido');
    expect(item.pis).toEqual({ CST: '01', vBC_cents: 10_000, pPIS_ppm: pis, vPIS_cents: taxOf(10_000, pis) });
    expect(result.cfop).toBe('5307');
  });

  it('item com FUST exigido → pending FUST com a lei que falta', async () => {
    const found = await gaps(input({ items: [{ itemId: 'linha-1', valueCents: 10_000, cClass: '0801201', fustFunttel: true }] }));
    const fust = found.find((gap) => gap.message.includes('FUST'));
    expect(fust?.code).toBe('TAX_RULE_PENDING_OFFICIAL_SOURCE');
    expect(fust?.message).toContain('Lei 9.998/2000');
    expect(fust?.message).toContain('Lei 10.052/2000');
    expect(fust?.message).toContain('PEND-55');
  });

  it('IBS/CBS 2026 da NFCom pela C4 com a fonte', async () => {
    const result = await ok(input());
    const item = result.items[0]!;
    const icms = taxOf(10_000, 170_000);
    const pis = taxOf(10_000, catalogRate('nacional.pis.cumulativo.lucro-presumido'));
    const cofins = taxOf(10_000, catalogRate('nacional.cofins.cumulativa.lucro-presumido'));
    const base = 10_000 - icms - pis - cofins;
    const cbs = item.reformLines.find((line) => line.taxKind === 'cbs')!;
    expect(cbs).toMatchObject({ ruleId: 'nacional.cbs.ano-teste-2026', baseCents: base, ratePpm: catalogRate('nacional.cbs.ano-teste-2026'), informative: true });
    expect(cbs.source.article).toContain('346');
    expect(item.ibsCbs).toMatchObject({ CST: '000', cClassTrib: '000001', gIBSCBS: { vBC_cents: base } });
    expect(result.rules.map((rule) => rule.id)).toEqual(expect.arrayContaining(['nacional.cbs.ano-teste-2026', 'nacional.ibs-uf.ano-teste-2026']));
  });

  it('ICMS sem regra da empresa → recusa pedindo a alíquota interna (regra nacional nunca vale para a interna)', async () => {
    const found = await gaps(input(), deps([]));
    expect(found.find((gap) => gap.taxKind === 'icms')?.message).toContain('Cadastre a alíquota interna de ICMS de GO');
  });

  it('assinante em outra UF → recusa (partilha com a UF de destino não calculada)', async () => {
    const found = await gaps(input({ consumer: { uf: 'SP', cityIbge: SAO_PAULO } }));
    expect(found.find((gap) => gap.taxKind === 'icms')?.message).toContain('interestadual');
  });

  it('Simples Nacional → ICMSSN sem destaque e sem PIS/COFINS', async () => {
    const profile = transportProfile({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' });
    const result = await ok(input({ establishment: { id: MATRIZ, uf: 'GO', cityIbge: GOIANIA, profile } }));
    expect(result.items[0]!.icms).toEqual({ ICMSSN: { CST: '90', indSN: '1' } });
    expect(result.items[0]!.pis).toBeNull();
  });

  it('cClass fora do formato ou fora da tabela recusa com o código', async () => {
    const found = await gaps(input({ items: [{ itemId: 'linha-1', valueCents: 10_000, cClass: '0100101', fustFunttel: false }] }));
    expect(found.find((gap) => gap.code === 'FISCAL_CODE_NOT_FOUND')?.message).toContain('0100101');
  });
});
