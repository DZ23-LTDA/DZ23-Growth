import { describe, expect, it } from 'vitest';

import { assertStripeTestKey, proofExitCode, proveStripePrices, stripePriceEnvKeys } from '../scripts/stripe-price-proof.js';
import { PLAN_PRICES_CENTS } from '../shared/src/plan-matrix.js';

import type { StripePriceLike } from '../scripts/stripe-price-proof.js';

/**
 * D6b item 5 — preço cobrado = preço mostrado. A prova busca cada
 * STRIPE_PRICE_* na Stripe e compara valor, moeda e recorrência com
 * PLAN_PRICES_CENTS. Aqui com um cliente Stripe falso: sem rede.
 */

function env(): Record<string, string> {
  return Object.fromEntries(stripePriceEnvKeys().map(({ envKey }) => [envKey, `price_${envKey.toLowerCase()}`]));
}

function fakeStripe(overrides: Record<string, Partial<StripePriceLike>> = {}) {
  const byId = new Map<string, StripePriceLike>();
  for (const { envKey, planCode, cycle } of stripePriceEnvKeys()) {
    const id = `price_${envKey.toLowerCase()}`;
    byId.set(id, {
      id,
      active: true,
      currency: 'brl',
      unit_amount: PLAN_PRICES_CENTS[planCode][cycle],
      recurring: cycle === 'yearly'
        ? { interval: 'year', interval_count: 1 }
        : { interval: 'month', interval_count: cycle === 'sixMonth' ? 6 : 1 },
      ...overrides[envKey],
    });
  }
  return {
    retrieve: async (id: string) => {
      const price = byId.get(id);
      if (!price) throw Object.assign(new Error('No such price'), { type: 'StripeInvalidRequestError', statusCode: 404, code: 'resource_missing' });
      return price;
    },
  };
}

describe('stripe-price-proof', () => {
  it('lista os 12 STRIPE_PRICE_* (4 planos × 3 ciclos)', () => {
    expect(stripePriceEnvKeys()).toHaveLength(12);
    expect(stripePriceEnvKeys().map((item) => item.envKey)).toContain('STRIPE_PRICE_BUSINESS_SIX_MONTH');
  });

  it('passa quando todo price bate com PLAN_PRICES_CENTS', async () => {
    const result = await proveStripePrices({ env: env(), prices: fakeStripe() });
    expect(result.ok).toBe(true);
    expect(result.divergences).toEqual([]);
    expect(result.rows).toHaveLength(12);
  });

  it.each([
    ['valor diferente', 'STRIPE_PRICE_STARTER_MONTHLY', { unit_amount: 7900 }, /unit_amount/u],
    ['moeda diferente', 'STRIPE_PRICE_PROFESSIONAL_YEARLY', { currency: 'usd' }, /currency/u],
    ['recorrência semestral errada', 'STRIPE_PRICE_BUSINESS_SIX_MONTH', { recurring: { interval: 'month', interval_count: 1 } }, /recurring/u],
    ['anual cobrado como mensal', 'STRIPE_PRICE_ENTERPRISE_YEARLY', { recurring: { interval: 'month', interval_count: 12 } }, /recurring/u],
    ['price inativo', 'STRIPE_PRICE_STARTER_YEARLY', { active: false }, /inativo/u],
    ['price avulso (sem recorrência)', 'STRIPE_PRICE_STARTER_SIX_MONTH', { recurring: null }, /recurring/u],
  ] as const)('falha fechado em divergência: %s', async (_name, envKey, override, pattern) => {
    const result = await proveStripePrices({ env: env(), prices: fakeStripe({ [envKey]: override }) });
    expect(result.ok).toBe(false);
    expect(result.divergences.join('\n')).toMatch(new RegExp(envKey, 'u'));
    expect(result.divergences.join('\n')).toMatch(pattern);
  });

  it('DEC-67: a prova espera os preços novos da matriz e recusa um price ainda no valor antigo', async () => {
    const ok = await proveStripePrices({ env: env(), prices: fakeStripe() });
    const esperado = Object.fromEntries(ok.rows.map((row) => [row.envKey, row.expectedCents]));
    expect(esperado).toMatchObject({
      STRIPE_PRICE_STARTER_MONTHLY: 14990, STRIPE_PRICE_STARTER_SIX_MONTH: 76740, STRIPE_PRICE_STARTER_YEARLY: 125880,
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 24990, STRIPE_PRICE_PROFESSIONAL_SIX_MONTH: 127440, STRIPE_PRICE_PROFESSIONAL_YEARLY: 209880,
      STRIPE_PRICE_BUSINESS_MONTHLY: 39990, STRIPE_PRICE_BUSINESS_SIX_MONTH: 203940, STRIPE_PRICE_BUSINESS_YEARLY: 335880,
      STRIPE_PRICE_ENTERPRISE_MONTHLY: 59990, STRIPE_PRICE_ENTERPRISE_SIX_MONTH: 305940, STRIPE_PRICE_ENTERPRISE_YEARLY: 503880,
    });
    const antigo = await proveStripePrices({ env: env(), prices: fakeStripe({ STRIPE_PRICE_STARTER_MONTHLY: { unit_amount: 7990 } }) });
    expect(antigo.ok).toBe(false);
    expect(antigo.divergences.join('\n')).toMatch(/STRIPE_PRICE_STARTER_MONTHLY.*unit_amount 7990 ≠ 14990/u);
  });

  it('falha fechado quando falta a variável ou a Stripe não acha o price', async () => {
    const semVariavel = env();
    delete semVariavel.STRIPE_PRICE_BUSINESS_MONTHLY;
    const faltando = await proveStripePrices({ env: semVariavel, prices: fakeStripe() });
    expect(faltando.ok).toBe(false);
    expect(faltando.divergences.join('\n')).toMatch(/STRIPE_PRICE_BUSINESS_MONTHLY.*não configurado/u);

    const inexistente = await proveStripePrices({ env: { ...env(), STRIPE_PRICE_BUSINESS_MONTHLY: 'price_sumiu' }, prices: fakeStripe() });
    expect(inexistente.ok).toBe(false);
    expect(inexistente.divergences.join('\n')).toMatch(/STRIPE_PRICE_BUSINESS_MONTHLY.*não encontrado/u);
  });

  it('distingue price inexistente (404) de chave recusada ou rede — os dois falham fechado (DeepSeek D6c #18)', async () => {
    const inexistente = await proveStripePrices({ env: { ...env(), STRIPE_PRICE_BUSINESS_MONTHLY: 'price_sumiu' }, prices: fakeStripe() });
    expect(inexistente.failures).toEqual(['PRICE_NOT_FOUND']);
    expect(proofExitCode(inexistente)).toBe(1);

    const chaveRecusada = await proveStripePrices({
      env: env(),
      prices: { retrieve: async () => { throw Object.assign(new Error('Invalid API Key provided'), { type: 'StripeAuthenticationError', statusCode: 401 }); } },
    });
    expect(chaveRecusada.ok).toBe(false);
    expect(chaveRecusada.failures).toEqual(['STRIPE_UNAVAILABLE']);
    expect(chaveRecusada.divergences.join('\n')).toMatch(/Stripe indisponível ou chave recusada.*StripeAuthenticationError/u);
    expect(chaveRecusada.divergences.join('\n')).not.toMatch(/Invalid API Key/u);
    expect(proofExitCode(chaveRecusada)).toBe(2);

    const rede = await proveStripePrices({ env: env(), prices: { retrieve: async () => { throw new TypeError('fetch failed'); } } });
    expect(rede.failures).toEqual(['STRIPE_UNAVAILABLE']);

    const divergente = await proveStripePrices({ env: env(), prices: fakeStripe({ STRIPE_PRICE_STARTER_MONTHLY: { unit_amount: 1 } }) });
    expect(divergente.failures).toEqual(['PRICE_MISMATCH']);
    expect(proofExitCode(divergente)).toBe(1);
    expect(proofExitCode(await proveStripePrices({ env: env(), prices: fakeStripe() }))).toBe(0);
  });

  it('o script não chama process.exit (usa process.exitCode)', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../scripts/stripe-price-proof.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/process\.exit\(/u);
    expect(source).toMatch(/process\.exitCode = proofExitCode\(result\)/u);
  });

  it('só aceita chave de teste, a não ser com liberação explícita', () => {
    expect(() => assertStripeTestKey(undefined, false)).toThrow(/STRIPE_SECRET_KEY/u);
    expect(() => assertStripeTestKey('sk_live_x', false)).toThrow(/teste/u);
    expect(() => assertStripeTestKey('rk_live_x', false)).toThrow(/teste/u);
    expect(() => assertStripeTestKey('sk_test_x', false)).not.toThrow();
    expect(() => assertStripeTestKey('rk_test_x', false)).not.toThrow();
    expect(() => assertStripeTestKey('sk_live_x', true)).not.toThrow();
  });
});
