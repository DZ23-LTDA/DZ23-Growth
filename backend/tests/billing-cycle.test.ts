import { describe, expect, it } from 'vitest';

import { createBillingPlansFromEnv } from '../api/src/billing/plans/billing-plan.catalog.js';
import { resolveStripePriceId } from '../api/src/billing/stripe-node.gateway.js';
import { normalizeBillingCycle } from '../shared/src/billing-cycle.js';
import { normalizeBillingCycle as normalizeFromMatrix } from '../shared/src/plan-matrix.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { buildTestApp } from './helpers/app.js';

import type { AppEnv } from '../api/src/config/env.js';

/**
 * Ciclo do checkout (A02). O link `cycle=annual` caía no mensal em silêncio:
 * o frontend só conhecia `yearly`/`sixMonth` e o resto virava `monthly`.
 * Agora um único normalizador, compartilhado, aceita os apelidos e devolve
 * `null` para qualquer outro valor — e o servidor recusa `null` com 400.
 */
describe('normalizeBillingCycle', () => {
  it.each([
    ['monthly', 'monthly'], ['mensal', 'monthly'], ['mes', 'monthly'], ['1m', 'monthly'],
    ['MONTHLY', 'monthly'], ['Mensal', 'monthly'],
    ['sixmonth', 'sixMonth'], ['sixMonth', 'sixMonth'], ['six_month', 'sixMonth'], ['semiannual', 'sixMonth'],
    ['semestral', 'sixMonth'], ['6m', 'sixMonth'], ['SEMESTRAL', 'sixMonth'], ['6M', 'sixMonth'],
    ['yearly', 'yearly'], ['annual', 'yearly'], ['anual', 'yearly'], ['ano', 'yearly'], ['12m', 'yearly'],
    ['ANNUAL', 'yearly'], ['Anual', 'yearly'], [' annual ', 'yearly'],
  ] as const)('%s → %s', (entrada, esperado) => {
    expect(normalizeBillingCycle(entrada)).toBe(esperado);
  });

  it.each(['', '   ', 'semanal', 'xyz', 'trimestral', '3m', 'month', 'year'])('"%s" → null', (entrada) => {
    expect(normalizeBillingCycle(entrada)).toBeNull();
  });

  it('null → null', () => {
    expect(normalizeBillingCycle(null)).toBeNull();
  });

  it('é a mesma função que o frontend recebe pela matriz', () => {
    expect(normalizeFromMatrix).toBe(normalizeBillingCycle);
  });
});

const PLANOS = ['STARTER', 'PROFESSIONAL', 'BUSINESS', 'ENTERPRISE'] as const;
const CICLOS = [['MONTHLY', 'monthly'], ['SIX_MONTH', 'sixMonth'], ['YEARLY', 'yearly']] as const;

function envComTodosOsPrecos(): AppEnv {
  const env: Record<string, string> = {};
  for (const plano of PLANOS) {
    for (const [sufixo] of CICLOS) {
      env[`STRIPE_PRICE_${plano}_${sufixo}`] = `price_${plano.toLowerCase()}_${sufixo.toLowerCase()}`;
    }
  }
  return env as unknown as AppEnv;
}

describe('price ID por plano × ciclo', () => {
  const planos = createBillingPlansFromEnv(envComTodosOsPrecos());

  for (const plano of PLANOS) {
    for (const [sufixo, ciclo] of CICLOS) {
      it(`${plano} ${ciclo} → STRIPE_PRICE_${plano}_${sufixo}`, () => {
        const plan = planos.find((item) => item.code === plano.toLowerCase());
        expect(resolveStripePriceId(plan, ciclo)).toBe(`price_${plano.toLowerCase()}_${sufixo.toLowerCase()}`);
      });
    }
  }

  it('sem price ID do ciclo não cai no de outro ciclo', () => {
    const plan = createBillingPlansFromEnv({ STRIPE_PRICE_BUSINESS_MONTHLY: 'price_business_monthly' } as unknown as AppEnv)
      .find((item) => item.code === 'business');
    expect(resolveStripePriceId(plan, 'yearly')).toBeUndefined();
    expect(resolveStripePriceId(plan, 'sixMonth')).toBeUndefined();
  });
});

describe('o servidor recusa ciclo inválido', () => {
  const publico = {
    ownerEmail: 'dona@example.com',
    ownerName: 'Dona Teste',
    companyName: 'Empresa Teste',
    planCode: 'business',
    successUrl: 'https://app.dz23.com.br/checkout/success',
    cancelUrl: 'https://app.dz23.com.br/checkout/cancel',
    consents: {
      termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
      privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
      acceptedAt: new Date(Date.now() - 60_000).toISOString(),
    },
  };

  it.each(['semanal', 'xyz', ''])('checkout público com ciclo "%s" → 400 BILLING_CYCLE_INVALID', async (ciclo) => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/billing/checkout/public-session',
        payload: { ...publico, interval: ciclo },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'BILLING_CYCLE_INVALID' });
    } finally {
      await context.close();
    }
  });

  it('checkout autenticado com ciclo inválido → 400 BILLING_CYCLE_INVALID', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/billing/checkout/session',
        payload: {
          tenantId: 'tenant_a', companyId: 'company_a', planCode: 'business', interval: 'semanal',
          successUrl: 'https://app.dz23.com.br/s', cancelUrl: 'https://app.dz23.com.br/c',
        },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'BILLING_CYCLE_INVALID' });
    } finally {
      await context.close();
    }
  });

  it('aceita o formato { plan, cycle } com apelido e não vira mensal', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/billing/checkout/public-session',
        payload: { ...publico, planCode: undefined, plan: 'business', cycle: 'annual' },
      });
      // O app de teste não libera a origem de retorno: o pedido para na etapa
      // seguinte à validação do corpo. Chegar nela prova que { plan, cycle }
      // com apelido passou pelo schema estrito.
      expect(response.json().code).toBe('BILLING_RETURN_URL_NOT_ALLOWED');
    } finally {
      await context.close();
    }
  });
});
