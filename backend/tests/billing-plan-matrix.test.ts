import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { PLAN_CODES, PLAN_PRICES_CENTS } from '../shared/src/plan-matrix.js';
import { buildTestApp } from './helpers/app.js';

/**
 * Fonte única de preço (A01, D7). O preço morava em três lugares — o catálogo
 * do frontend, o texto da landing e o Stripe — e cada um podia mudar sozinho.
 * Agora a matriz declara o valor em centavos, a API o publica e a landing só
 * mostra o que a API devolveu.
 */
describe('preço dos planos: uma declaração só', () => {
  it('declara exatamente os preços de D7, em centavos', () => {
    expect(PLAN_PRICES_CENTS).toEqual({
      starter: { monthly: 7990, sixMonth: 40749, yearly: 67116 },
      professional: { monthly: 10990, sixMonth: 56049, yearly: 92316 },
      business: { monthly: 16450, sixMonth: 83895, yearly: 138180 },
      enterprise: { monthly: 21990, sixMonth: 112149, yearly: 184716 },
    });
  });

  it('a landing não guarda nenhum preço escrito à mão', () => {
    const arquivo = fileURLToPath(new URL('../../src/pages/landing-pricing.ts', import.meta.url));
    const fonte = readFileSync(arquivo, 'utf8');
    expect(fonte).not.toMatch(/\d+,\d{2}|R\$\s*\d/u);
  });

  it('GET /api/billing/plans publica o preço de cada plano a partir da matriz', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({ method: 'GET', url: '/api/billing/plans' });
      expect(response.statusCode).toBe(200);
      const plans = response.json().data.plans as Array<{ code: string; prices?: unknown }>;
      expect(plans.map((plan) => plan.code).sort()).toEqual([...PLAN_CODES].sort());
      for (const plan of plans) {
        expect(plan.prices).toEqual(PLAN_PRICES_CENTS[plan.code as keyof typeof PLAN_PRICES_CENTS]);
      }
    } finally {
      await context.close();
    }
  });
});
