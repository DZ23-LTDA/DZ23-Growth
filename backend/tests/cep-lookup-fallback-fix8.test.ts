import { afterEach, describe, expect, it, vi } from 'vitest';

import { CepLookupCache, lookupCep } from '../api/src/public-lookups/cep.lookup.js';

/*
 * F1-FIX8 item 3 (BAIXO): a recusa do ViaCEP (`{ "erro": true }`) é confiável. Se o ViaCEP diz que o
 * CEP não existe e a BrasilAPI falha, a resposta continua CEP_NOT_FOUND (404). Só quando os dois
 * falham a resposta é CEP_PROVIDER_UNAVAILABLE (502). Nenhum teste chama a rede: `fetch` falso.
 */
const providers = [
  { name: 'viacep' as const, urlTemplate: 'https://viacep.provedor.test/ws/{cep}/json/' },
  { name: 'brasilapi' as const, urlTemplate: 'https://brasilapi.provedor.test/api/cep/v2/{cep}' },
];

type Behavior = () => Promise<Response>;
const viacepSaysMissing: Behavior = async () => Response.json({ erro: true });
const viacepSaysMissingAsText: Behavior = async () => Response.json({ erro: 'true' });
const http503: Behavior = async () => new Response('', { status: 503 });
const http500: Behavior = async () => new Response('falhou', { status: 500 });
const networkError: Behavior = async () => { throw new TypeError('fetch failed'); };
const brokenJson: Behavior = async () => new Response('{ não é json', { status: 200, headers: { 'content-type': 'application/json' } });

function fetcherFor(viacep: Behavior, brasilapi: Behavior) {
  return vi.fn<typeof fetch>(async (url) => (String(url).includes('viacep') ? viacep() : brasilapi()));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('F1-FIX8 item 3: recusa do ViaCEP com BrasilAPI fora do ar', () => {
  it.each([
    ['503', http503],
    ['500', http500],
    ['erro de rede', networkError],
    ['JSON quebrado', brokenJson],
  ])('ViaCEP diz "não existe" e a BrasilAPI falha (%s): 404 CEP_NOT_FOUND', async (_label, brasilapi) => {
    const fetcher = fetcherFor(viacepSaysMissing, brasilapi);
    await expect(lookupCep('99999999', { fetch: fetcher, providers })).rejects.toMatchObject({ code: 'CEP_NOT_FOUND', statusCode: 404 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('ViaCEP com `erro: "true"` (texto) também é recusa confiável', async () => {
    const fetcher = fetcherFor(viacepSaysMissingAsText, http503);
    await expect(lookupCep('99999999', { fetch: fetcher, providers })).rejects.toMatchObject({ code: 'CEP_NOT_FOUND', statusCode: 404 });
  });

  it('ViaCEP diz "não existe" e a BrasilAPI estoura o prazo: continua 404 CEP_NOT_FOUND', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>((url, init) => (String(url).includes('viacep')
      ? viacepSaysMissing()
      : new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })));
    const promise = lookupCep('99999999', { fetch: fetcher, providers, timeoutMs: 50 });
    const assertion = expect(promise).rejects.toMatchObject({ code: 'CEP_NOT_FOUND', statusCode: 404 });
    await vi.advanceTimersByTimeAsync(200);
    await assertion;
  });

  it('a recusa não entra no cache: depois, com o provedor de volta, a consulta acha o CEP', async () => {
    const cache = new CepLookupCache();
    await expect(lookupCep('01001000', { fetch: fetcherFor(viacepSaysMissing, http503), providers, cache })).rejects.toMatchObject({ code: 'CEP_NOT_FOUND' });
    expect(cache.size).toBe(0);

    // F1-FIX9 item 7: a segunda consulta acontece de verdade, com o mesmo cache, e acha o CEP.
    const viacepFinds: Behavior = async () => Response.json({ cep: '01001-000', logradouro: 'Praça da Sé', bairro: 'Sé', localidade: 'São Paulo', uf: 'SP', ibge: '3550308' });
    const second = fetcherFor(viacepFinds, http503);
    await expect(lookupCep('01001000', { fetch: second, providers, cache })).resolves.toMatchObject({ provider: 'viacep', city: 'São Paulo', state: 'SP', street: 'Praça da Sé' });
    expect(second).toHaveBeenCalled();
    expect(cache.size).toBe(1);
  });
});

describe('F1-FIX8 item 3: os dois provedores falham', () => {
  it.each([
    ['503 e 503', http503, http503],
    ['500 e erro de rede', http500, networkError],
    ['erro de rede e erro de rede', networkError, networkError],
    ['JSON quebrado e 503', brokenJson, http503],
  ])('%s: 502 CEP_PROVIDER_UNAVAILABLE (nunca "não encontrado")', async (_label, viacep, brasilapi) => {
    const fetcher = fetcherFor(viacep, brasilapi);
    await expect(lookupCep('01001000', { fetch: fetcher, providers })).rejects.toMatchObject({ code: 'CEP_PROVIDER_UNAVAILABLE', statusCode: 502 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('ViaCEP falha e a BrasilAPI acha o CEP: devolve o endereço da BrasilAPI', async () => {
    const fetcher = fetcherFor(http503, async () => Response.json({ cep: '01001000', street: 'Praça da Sé', neighborhood: 'Sé', city: 'São Paulo', state: 'SP' }));
    await expect(lookupCep('01001000', { fetch: fetcher, providers })).resolves.toMatchObject({ provider: 'brasilapi', city: 'São Paulo', state: 'SP' });
  });
});
