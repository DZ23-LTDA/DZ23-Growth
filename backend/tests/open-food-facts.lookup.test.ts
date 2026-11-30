import { describe, expect, it, vi } from 'vitest';

import { lookupOpenFoodFacts, normalizeGtin } from '../api/src/public-lookups/open-food-facts.lookup.js';

describe('Open Food Facts lookup', () => {
  it('rejects an invalid checksum before external traffic', () => {
    expect(() => normalizeGtin('7894900011520')).toThrowError(expect.objectContaining({ code: 'BARCODE_INVALID', statusCode: 400 }));
  });

  it('returns only bounded product fields with provider provenance', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({
      status: 1,
      product: { code: '0737628064502', product_name: '  Thai\nPeanut Noodles  ', brands: 'Thai Kitchen', ignored: 'secret' },
    }));

    await expect(lookupOpenFoodFacts('737628064502', { fetch: fetcher })).resolves.toEqual({
      code: '737628064502', found: true, name: 'Thai Peanut Noodles', brands: 'Thai Kitchen',
      provider: 'open_food_facts', sourceUrl: 'https://world.openfoodfacts.org/product/737628064502',
    });
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(String(url)).toBe('https://world.openfoodfacts.org/api/v2/product/737628064502?fields=code%2Cproduct_name%2Cbrands');
    expect(init?.headers).toMatchObject({ accept: 'application/json', 'user-agent': expect.stringContaining('DZ23/1.0') });
    expect(init?.redirect).toBe('error');
  });

  it('distinguishes a valid but unknown barcode', async () => {
    await expect(lookupOpenFoodFacts('737628064502', { fetch: vi.fn(async () => Response.json({ status: 0 })) })).resolves.toMatchObject({
      code: '737628064502', found: false, provider: 'open_food_facts',
    });
  });

  it('does not expose an oversized or mismatched provider response', async () => {
    await expect(lookupOpenFoodFacts('737628064502', { fetch: vi.fn(async () => Response.json({ status: 1, product: { code: '7894900011517', product_name: 'Outro' } })) })).rejects.toMatchObject({ code: 'BARCODE_PROVIDER_RESPONSE_INVALID' });
    await expect(lookupOpenFoodFacts('737628064502', { fetch: vi.fn(async () => new Response('{}', { headers: { 'content-length': String(300_000) } })) })).rejects.toMatchObject({ code: 'BARCODE_PROVIDER_RESPONSE_INVALID' });
  });
});
