import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F1-FIX1 item 15: nenhum exemplo de ambiente traz ID real de preço ou produto da Stripe
 * (price_..., prod_...). Todos usam o mesmo formato de placeholder dos outros exemplos.
 */
const FILES = ['.env.example', '.env.development.example', '.env.production.example', '.env.staging.example'];

function read(file: string): string {
  return readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
}

describe('IDs da Stripe nos exemplos de ambiente (F1-FIX1)', () => {
  it.each(FILES)('%s não tem price_/prod_ reais', (file) => {
    const ids = [...read(file).matchAll(/^(STRIPE_(?:PRICE|PRODUCT)_\w+)=((?:price|prod)_\S+)$/gmu)].map((match) => `${match[1]}=${match[2]}`);
    expect(ids).toEqual([]);
  });

  it.each(['.env.example', '.env.development.example'])('%s usa placeholder no formato dos outros planos', (file) => {
    const text = read(file);
    expect(text).toMatch(/^STRIPE_PRODUCT_STARTER=placeholder-stripe-product-starter$/mu);
    expect(text).toMatch(/^STRIPE_PRICE_STARTER_MONTHLY=placeholder-stripe-price-starter-monthly$/mu);
    expect(text).toMatch(/^STRIPE_PRICE_STARTER_YEARLY=placeholder-stripe-price-starter-yearly$/mu);
  });
});
