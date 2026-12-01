import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  PLAN_CODES,
  PLAN_DISPLAY_NAMES,
  PLAN_LIMITS,
  PLAN_PRICES_CENTS,
  PLAN_REVENUE_BANDS,
  planAnnualSavingsCents,
  planDisplayName,
  planMonthlyEquivalentCents,
  recommendPlanByAnnualRevenue,
} from '../shared/src/plan-matrix.js';
import { buildTestApp } from './helpers/app.js';

/**
 * Fonte única de preço (A01, D7). O preço morava em três lugares — o catálogo
 * do frontend, o texto da landing e o Stripe — e cada um podia mudar sozinho.
 * Agora a matriz declara o valor em centavos, a API o publica e a landing só
 * mostra o que a API devolveu.
 */
describe('preço dos planos: uma declaração só', () => {
  it('declara exatamente os preços da DEC-67 (dona, 2026-11-30), em centavos', () => {
    expect(PLAN_PRICES_CENTS).toEqual({
      starter: { monthly: 14990, sixMonth: 76740, yearly: 125880 },
      professional: { monthly: 24990, sixMonth: 127440, yearly: 209880 },
      business: { monthly: 39990, sixMonth: 203940, yearly: 335880 },
      enterprise: { monthly: 59990, sixMonth: 305940, yearly: 503880 },
    });
  });

  it('DEC-67: equivalente mensal do semestral e do anual, e economia anual', () => {
    expect(PLAN_CODES.map((code) => planMonthlyEquivalentCents(code, 'sixMonth'))).toEqual([12790, 21240, 33990, 50990]);
    expect(PLAN_CODES.map((code) => planMonthlyEquivalentCents(code, 'yearly'))).toEqual([10490, 17490, 27990, 41990]);
    expect(PLAN_CODES.map((code) => planMonthlyEquivalentCents(code, 'monthly'))).toEqual([14990, 24990, 39990, 59990]);
    expect(PLAN_CODES.map((code) => planAnnualSavingsCents(code))).toEqual([54000, 90000, 144000, 216000]);
  });

  it('DEC-67: semestral ~15% e anual 30% mais baratos que as mensalidades', () => {
    for (const code of PLAN_CODES) {
      const { monthly, sixMonth, yearly } = PLAN_PRICES_CENTS[code];
      const descontoSemestral = 1 - sixMonth / (monthly * 6);
      expect(descontoSemestral).toBeGreaterThan(0.14);
      expect(descontoSemestral).toBeLessThan(0.16);
      expect(1 - yearly / (monthly * 12)).toBeCloseTo(0.3, 2);
    }
  });
});

describe('nome exibido e faixa de faturamento (DEC-67)', () => {
  it('as chaves internas ficam; o cliente vê Essencial, Controle, Avançado e Performance', () => {
    expect(PLAN_CODES).toEqual(['starter', 'professional', 'business', 'enterprise']);
    expect(PLAN_DISPLAY_NAMES).toEqual({
      starter: 'Essencial',
      professional: 'Controle',
      business: 'Avançado',
      enterprise: 'Performance',
    });
    expect(planDisplayName('business')).toBe('Avançado');
  });

  it('cada plano declara a faixa de faturamento anual, em reais, com o texto para o cliente', () => {
    expect(PLAN_REVENUE_BANDS).toEqual({
      starter: { minAnnualRevenueBrl: 0, maxAnnualRevenueBrl: 81_000, label: 'até R$ 81 mil/ano' },
      professional: { minAnnualRevenueBrl: 81_000, maxAnnualRevenueBrl: 360_000, label: 'R$ 81 mil a R$ 360 mil/ano' },
      business: { minAnnualRevenueBrl: 360_000, maxAnnualRevenueBrl: 1_500_000, label: 'R$ 360 mil a R$ 1,5 mi/ano' },
      enterprise: { minAnnualRevenueBrl: 1_500_000, maxAnnualRevenueBrl: null, label: 'acima de R$ 1,5 mi/ano' },
    });
  });

  it('a faixa só recomenda (o dono declara o faturamento): teto inclusivo', () => {
    expect(recommendPlanByAnnualRevenue(0)).toBe('starter');
    expect(recommendPlanByAnnualRevenue(81_000)).toBe('starter');
    expect(recommendPlanByAnnualRevenue(81_000.01)).toBe('professional');
    expect(recommendPlanByAnnualRevenue(360_000)).toBe('professional');
    expect(recommendPlanByAnnualRevenue(360_001)).toBe('business');
    expect(recommendPlanByAnnualRevenue(1_500_000)).toBe('business');
    expect(recommendPlanByAnnualRevenue(1_500_001)).toBe('enterprise');
  });

  it('faturamento inválido não recomenda nada (não bloqueia, não chuta)', () => {
    expect(recommendPlanByAnnualRevenue(Number.NaN)).toBeNull();
    expect(recommendPlanByAnnualRevenue(-1)).toBeNull();
    expect(recommendPlanByAnnualRevenue(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('a faixa de faturamento não vira limite de uso', () => {
    for (const code of PLAN_CODES) {
      expect(Object.keys(PLAN_LIMITS[code]).some((key) => /revenue|faturamento/iu.test(key))).toBe(false);
    }
  });

  it('GET /api/billing/plans devolve o nome exibido de cada plano', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({ method: 'GET', url: '/api/billing/plans' });
      const plans = response.json().data.plans as Array<{ code: keyof typeof PLAN_DISPLAY_NAMES; name: string }>;
      expect(plans).toHaveLength(4);
      for (const plan of plans) expect(plan.name).toBe(PLAN_DISPLAY_NAMES[plan.code]);
    } finally {
      await context.close();
    }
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
