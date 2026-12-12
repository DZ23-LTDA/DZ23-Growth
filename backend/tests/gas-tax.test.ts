import { describe, expect, it } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { calculateGasTaxes } from '../api/src/fiscal/tax-engine/gas/index.js';
import { ANAPOLIS, FACT_DATE, GOIANIA, KNOWN_AT, MATRIZ, catalogRate, internalRule, transportDeps, transportProfile, transportRepository } from './helpers/transport-tax-fixtures.js';
import { operationFor } from './helpers/fiscal-cenarios.js';

import type { GasTaxInput } from '../api/src/fiscal/tax-engine/gas/index.js';

/*
 * F4-M6 (REQ-F4-113): cálculo da NFGas — ICMS (alíquota interna da EMPRESA, SINTETICA), PIS/COFINS (C3) e IBS/CBS (C4,
 * indicador ind_nfgas da cClassTrib). Alíquotas legais lidas do catálogo real.
 */
const NFGAS_OPERATION = (icms: Record<string, unknown> = {}) => operationFor({ name: 'Fornecimento de gás SINTETICO', documentType: 'nfgas', cfopInternal: '5652',
  cfopInterstate: null, cfopExport: null, icms: { cst: '00', ...icms }, pisCofins: { cst: '01' }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } });

function input(overrides: Partial<GasTaxInput> = {}): GasTaxInput {
  return {
    factDate: FACT_DATE, knownAt: KNOWN_AT,
    establishment: { id: MATRIZ, uf: 'GO', cityIbge: GOIANIA, profile: transportProfile() },
    consumer: { uf: 'GO', cityIbge: ANAPOLIS },
    operation: NFGAS_OPERATION(),
    items: [{ itemId: 'gas-1', valueCents: 26_260 }],
    ...overrides,
  };
}

describe('F4-M6: impostos da NFGas', () => {
  it('ICMS sem regra da empresa → pending com o que configurar', async () => {
    const outcome = await calculateGasTaxes(input(), transportDeps(transportRepository([])));
    expect(outcome.ok).toBe(false);
    const icms = !outcome.ok ? outcome.gaps.find((gap) => gap.taxKind === 'icms') : undefined;
    expect(icms?.message).toContain('Cadastre a alíquota interna de ICMS de GO');
    expect(icms?.message).toContain('Configurações fiscais');
  });

  it('NFGas interna: ICMS00 da regra SINTETICA, PIS/COFINS do catálogo e IBS/CBS com indicador ind_nfgas', async () => {
    const outcome = await calculateGasTaxes(input(), transportDeps(transportRepository([internalRule('GO', 170_000)])));
    if (!outcome.ok) throw new Error(outcome.gaps.map((gap) => gap.message).join(' | '));
    const item = outcome.items[0]!;
    expect(item.icms).toEqual({ ICMS00: { CST: '00', vBC_cents: 26_260, pICMS_ppm: 170_000, vICMS_cents: taxOf(26_260, 170_000) } });
    const cofins = catalogRate('nacional.cofins.cumulativa.lucro-presumido');
    expect(item.cofins).toEqual({ CST: '01', vBC_cents: 26_260, pCOFINS_ppm: cofins, vCOFINS_cents: taxOf(26_260, cofins) });
    expect(item.ibsCbs).toMatchObject({ CST: '000', cClassTrib: '000001' });
  });

  it('CST 20 com redução da regra de operação: pRedBC e base reduzida pela NBR 5891', async () => {
    const outcome = await calculateGasTaxes(input({ operation: NFGAS_OPERATION({ cst: '20', baseReductionPpm: 333_300 }) }),
      transportDeps(transportRepository([internalRule('GO', 170_000)])));
    if (!outcome.ok) throw new Error(outcome.gaps.map((gap) => gap.message).join(' | '));
    expect(outcome.items[0]!.icms.ICMS20).toMatchObject({ CST: '20', pRedBC_ppm: 333_300, pICMS_ppm: 170_000 });
  });

  it('Simples Nacional recusa (a NFGas não tem grupo de ICMS do Simples)', async () => {
    const profile = transportProfile({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' });
    const outcome = await calculateGasTaxes(input({ establishment: { id: MATRIZ, uf: 'GO', cityIbge: GOIANIA, profile } }), transportDeps(transportRepository([])));
    expect(!outcome.ok && outcome.gaps.find((gap) => gap.taxKind === 'icms')?.message).toContain('Simples Nacional');
  });
});
