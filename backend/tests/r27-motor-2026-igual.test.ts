import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { TaxCalculationError } from '../api/src/fiscal/tax-engine/index.js';
import { fiscalPreviewHash } from '../api/src/fiscal/tax-engine/preview.service.js';
import { establishmentOf, loadScenarios, runScenario, scenarioInput } from './helpers/fiscal-cenarios.js';

import type { Scenario } from './helpers/fiscal-cenarios.js';

/*
 * R27-B1 (REQ-R27-017): 2026 não muda nem um centavo. O retrato foi tirado no commit ccfa14a25, antes de qualquer mudança
 * do motor, com os cenários 01 a 16 e 18 a 23: itens, linhas, totais, regras, avisos, versão do motor e `previewHash`. A
 * comparação é do texto inteiro, então campo novo que apareça sozinho também reprova. A única diferença para aquele commit é a base do
 * PIS e da COFINS sem o ICMS destacado (e, por ela, a base da CBS e do IBS), recalculada por conta independente do motor.
 */

const RETRATO = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'reforma-2027', 'motor-2026-retrato.SINTETICO.json');
const two = (value: number) => String(value).padStart(2, '0');
const NUMBERS = [...Array.from({ length: 16 }, (_, index) => two(index + 1)), ...Array.from({ length: 6 }, (_, index) => two(index + 18))];
const SCENARIOS = loadScenarios().filter((scenario) => NUMBERS.includes(scenario.id));

type Options = { knownAt?: string; establishment?: 'matriz' | 'filial' };

async function portrait(scenario: Scenario): Promise<unknown[]> {
  const queries: Options[] = [{}, ...(scenario.outrasConsultas ?? []).map((other): Options => ({
    ...(other.knownAt ? { knownAt: other.knownAt } : {}), ...(other.estabelecimento ? { establishment: other.estabelecimento } : {}),
  }))];
  const out: unknown[] = [];
  for (const options of queries) {
    try {
      const result = await runScenario(scenario, options);
      const input = scenarioInput(scenario, options);
      const triggers = Object.fromEntries(input.items.map((item) => [item.itemId, scenario.reforma?.selectiveTaxTrigger ?? false]));
      const previewHash = fiscalPreviewHash({ establishmentId: establishmentOf(options.establishment ?? scenario.estabelecimento), model: input.documentType, input,
        reform: { triggers, originalFactDate: scenario.reforma?.originalFactDate ?? null }, result });
      out.push({ previewHash, result });
    } catch (error) {
      if (!(error instanceof TaxCalculationError)) throw error;
      out.push({ code: error.code, gaps: error.gaps });
    }
  }
  return out;
}

describe('R27-B1: o cálculo de 2026 é o mesmo de antes', () => {
  it('os 22 cenários de 2026 estão no retrato', () => {
    expect(SCENARIOS.map((scenario) => scenario.id)).toEqual(NUMBERS);
    expect(Object.keys(JSON.parse(readFileSync(RETRATO, 'utf8')) as object).sort()).toEqual(NUMBERS);
  });

  it.each(SCENARIOS.map((scenario) => [scenario.id, scenario] as const))('cenário %s: linhas, totais, versão do motor e previewHash idênticos', async (id, scenario) => {
    const current = await portrait(scenario);
    const saved = JSON.parse(readFileSync(RETRATO, 'utf8')) as Record<string, unknown>;
    expect(JSON.stringify(current)).toBe(JSON.stringify(saved[id]));
  });
});
