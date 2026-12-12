import { describe, expect, it } from 'vitest';

import { calculationView } from '../api/src/fiscal/tax-engine/calculation-view.js';
import { calculate, engine, input, internalIcms, item, ruleRepository } from './helpers/tax-engine-fixtures.js';

import type { TaxCalculationSnapshot } from '../api/src/fiscal/tax-engine/calculation.repository.js';

/*
 * FIX-O13 (item 6): "Impostos da nota" (detalhe) mostrava "Item <uuid>" — o snapshot do cálculo só guardava o id do item. O
 * motor passa a levar a descrição do item no resultado (o snapshot grava o resultado como veio) e a leitura do cálculo a
 * devolve; snapshot antigo, sem a descrição, devolve `description: null` (a tela mostra "Item N", nunca o id). SINTETICO.
 */
const noSources = { sources: async () => new Map() };

function snapshot(items: TaxCalculationSnapshot['result']['items']): TaxCalculationSnapshot {
  return {
    id: '00000000-0000-4000-8000-0000000000c1', tenantId: 't', companyId: 'c', establishmentId: 'e', inputSha256: 'a'.repeat(64), factDate: '2026-12-10',
    knownAt: '2026-12-10T12:00:00.000Z', engineVersion: 'fiscal-engine:v1', roundingRule: 'nbr5891-half-even-v1', rules: [], result: { items, totals: {} },
    totalCents: 0, createdBy: 'teste',
  };
}

describe('FIX-O13 (6): descrição do item nos impostos da nota', () => {
  it('o motor leva a descrição de cada item no resultado (e no snapshot)', async () => {
    const result = await calculate(input({ items: [item({ itemId: 'a', description: 'Cadeira SINTETICA' }), item({ itemId: 'b', description: 'Mesa SINTETICA' })] }),
      engine(ruleRepository([internalIcms('SP', 180000)])));
    expect(result.items.map((entry) => [entry.itemId, entry.description])).toEqual([['a', 'Cadeira SINTETICA'], ['b', 'Mesa SINTETICA']]);
  });

  it('a leitura do cálculo devolve a descrição; snapshot antigo (sem descrição) devolve null', async () => {
    const view = await calculationView(null, { tenantId: 't', companyId: 'c' }, snapshot([
      { itemId: '11111111-1111-4111-8111-111111111111', description: 'Serviço SINTETICO', cfop: null, taxes: [] },
      { itemId: '22222222-2222-4222-8222-222222222222', cfop: '5102', taxes: [] },
    ]), noSources);
    expect(view.items.map((entry) => ({ itemId: entry.itemId, description: entry.description }))).toEqual([
      { itemId: '11111111-1111-4111-8111-111111111111', description: 'Serviço SINTETICO' },
      { itemId: '22222222-2222-4222-8222-222222222222', description: null },
    ]);
  });
});
