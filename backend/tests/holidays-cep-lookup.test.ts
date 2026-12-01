import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CEP_LOOKUP_DEFAULT_PROVIDERS,
  CepLookupCache,
  lookupCep,
} from '../api/src/public-lookups/cep.lookup.js';
import {
  HOLIDAYS_LOOKUP_DEFAULT_BASE_URL,
  HolidaysLookupCache,
  lookupHolidays,
} from '../api/src/public-lookups/holidays.lookup.js';

/*
 * F1-FIX6 item 1: feriados (e CEP) consultados pelo backend, no padrão da consulta de CNPJ (A3):
 * `fetchPinnedPublicUrl`, só https, prazo, limite de tamanho e cache em memória. Nenhum teste
 * chama a API real: o `fetch` é sempre falso e injetado.
 */
const HOLIDAYS_URL = 'https://feriados.provedor.test/api/feriados/v1';

afterEach(() => {
  vi.useRealTimers();
});

function holidaysPayload() {
  return [
    { date: '2027-01-01', name: 'Confraternização mundial', type: 'national' },
    { date: '2027-04-21', name: 'Tiradentes', type: 'national', extra: 'não deve vazar' },
    { date: '2026-12-25', name: 'Natal de outro ano', type: 'national' },
    { date: 'amanhã', name: 'Data inválida', type: 'national' },
    { name: 'Sem data' },
  ];
}

describe('lookupHolidays (F1-FIX6 item 1)', () => {
  it('o padrão é a BrasilAPI por https', () => {
    expect(HOLIDAYS_LOOKUP_DEFAULT_BASE_URL).toBe('https://brasilapi.com.br/api/feriados/v1');
  });

  it('devolve só os feriados válidos do ano pedido, só com data, nome e tipo', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(holidaysPayload()));
    const result = await lookupHolidays('2027', { fetch: fetcher, baseUrl: HOLIDAYS_URL });
    expect(result).toEqual([
      { date: '2027-01-01', name: 'Confraternização mundial', type: 'national' },
      { date: '2027-04-21', name: 'Tiradentes', type: 'national' },
    ]);
    expect(String(fetcher.mock.calls[0]?.[0])).toBe(`${HOLIDAYS_URL}/2027`);
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
  });

  it('ano inválido: 400 sem consultar o provedor', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([]));
    for (const year of ['abc', '1899', '2200', '2027.5', '']) {
      await expect(lookupHolidays(year, { fetch: fetcher, baseUrl: HOLIDAYS_URL })).rejects.toMatchObject({ code: 'HOLIDAYS_INVALID_YEAR', statusCode: 400 });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('endereço do provedor que não é https é recusado sem chamar a rede', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(holidaysPayload()));
    await expect(lookupHolidays('2027', { fetch: fetcher, baseUrl: 'http://feriados.provedor.test/api' })).rejects.toMatchObject({ code: 'HOLIDAYS_PROVIDER_UNAVAILABLE' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('cache em memória por ano: a segunda consulta do mesmo ano não chama o provedor', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(holidaysPayload()));
    const cache = new HolidaysLookupCache();
    await lookupHolidays(2027, { fetch: fetcher, baseUrl: HOLIDAYS_URL, cache });
    await lookupHolidays('2027', { fetch: fetcher, baseUrl: HOLIDAYS_URL, cache });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await lookupHolidays(2028, { fetch: async () => Response.json([]), baseUrl: HOLIDAYS_URL, cache });
    expect(cache.size).toBe(2);
  });

  it('o cache vence: depois do prazo, consulta de novo', async () => {
    let now = 0;
    const cache = new HolidaysLookupCache({ ttlMs: 1_000, now: () => now });
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(holidaysPayload()));
    await lookupHolidays(2027, { fetch: fetcher, baseUrl: HOLIDAYS_URL, cache });
    now = 2_000;
    await lookupHolidays(2027, { fetch: fetcher, baseUrl: HOLIDAYS_URL, cache });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('provedor lento: 504 com prazo vencido', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const promise = lookupHolidays(2027, { fetch: fetcher, baseUrl: HOLIDAYS_URL, timeoutMs: 50 });
    const assertion = expect(promise).rejects.toMatchObject({ code: 'HOLIDAYS_PROVIDER_TIMEOUT', statusCode: 504 });
    await vi.advanceTimersByTimeAsync(60);
    await assertion;
  });

  it('resposta grande demais (com ou sem content-length) vira 502 sem ler tudo', async () => {
    const big = 'x'.repeat(70 * 1024);
    const declared = vi.fn<typeof fetch>(async () => new Response('[]', { headers: { 'content-length': String(1024 * 1024) } }));
    await expect(lookupHolidays(2027, { fetch: declared, baseUrl: HOLIDAYS_URL })).rejects.toMatchObject({ code: 'HOLIDAYS_PROVIDER_UNAVAILABLE', statusCode: 502 });
    const streamed = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    })));
    await expect(lookupHolidays(2027, { fetch: streamed, baseUrl: HOLIDAYS_URL })).rejects.toMatchObject({ code: 'HOLIDAYS_PROVIDER_UNAVAILABLE' });
  });

  it('404 do provedor: 404 HOLIDAYS_NOT_FOUND; erro, JSON quebrado ou não lista: 502', async () => {
    await expect(lookupHolidays(2027, { fetch: async () => new Response('', { status: 404 }), baseUrl: HOLIDAYS_URL })).rejects.toMatchObject({ code: 'HOLIDAYS_NOT_FOUND', statusCode: 404 });
    for (const response of [new Response('', { status: 500 }), new Response('{quebrado'), Response.json({ type: 'erro' })]) {
      await expect(lookupHolidays(2027, { fetch: async () => response, baseUrl: HOLIDAYS_URL })).rejects.toMatchObject({ code: 'HOLIDAYS_PROVIDER_UNAVAILABLE' });
    }
    await expect(lookupHolidays(2027, { fetch: async () => { throw new TypeError('rede'); }, baseUrl: HOLIDAYS_URL })).rejects.toMatchObject({ code: 'HOLIDAYS_PROVIDER_UNAVAILABLE' });
  });

  it('falha não entra no cache', async () => {
    const cache = new HolidaysLookupCache();
    await expect(lookupHolidays(2027, { fetch: async () => new Response('', { status: 500 }), baseUrl: HOLIDAYS_URL, cache })).rejects.toBeTruthy();
    expect(cache.size).toBe(0);
  });
});

const VIACEP = 'https://viacep.provedor.test/ws/{cep}/json/';
const BRASILAPI = 'https://brasilapi.provedor.test/api/cep/v2/{cep}';
const providers = [{ name: 'viacep' as const, urlTemplate: VIACEP }, { name: 'brasilapi' as const, urlTemplate: BRASILAPI }];

describe('lookupCep (F1-FIX6 item 1)', () => {
  it('os provedores padrão são ViaCEP e BrasilAPI, por https', () => {
    expect(CEP_LOOKUP_DEFAULT_PROVIDERS.map((provider) => provider.name)).toEqual(['viacep', 'brasilapi']);
    expect(CEP_LOOKUP_DEFAULT_PROVIDERS.every((provider) => provider.urlTemplate.startsWith('https://'))).toBe(true);
  });

  it('ViaCEP responde: devolve o endereço normalizado', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ cep: '01001-000', logradouro: 'Praça da Sé', bairro: 'Sé', localidade: 'São Paulo', uf: 'sp', ibge: '3550308', gia: 'x' }));
    const result = await lookupCep('01001-000', { fetch: fetcher, providers });
    expect(result).toEqual({ cep: '01001000', street: 'Praça da Sé', neighborhood: 'Sé', city: 'São Paulo', state: 'SP', ibgeCode: '3550308', provider: 'viacep' });
    expect(String(fetcher.mock.calls[0]?.[0])).toBe('https://viacep.provedor.test/ws/01001000/json/');
  });

  it('ViaCEP fora do ar: tenta a BrasilAPI', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => (String(url).includes('viacep')
      ? new Response('', { status: 503 })
      : Response.json({ cep: '01001000', street: 'Praça da Sé', neighborhood: 'Sé', city: 'São Paulo', state: 'SP' })));
    const result = await lookupCep('01001000', { fetch: fetcher, providers });
    expect(result).toMatchObject({ provider: 'brasilapi', street: 'Praça da Sé', state: 'SP' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('CEP que ninguém conhece: 404 CEP_NOT_FOUND com a próxima ação', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => (String(url).includes('viacep') ? Response.json({ erro: true }) : new Response('', { status: 404 })));
    await expect(lookupCep('99999999', { fetch: fetcher, providers })).rejects.toMatchObject({ code: 'CEP_NOT_FOUND', statusCode: 404, message: expect.stringMatching(/manualmente/u) });
  });

  it('CEP inválido: 400 sem consultar; provedor não https: recusado sem rede', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({}));
    await expect(lookupCep('123', { fetch: fetcher, providers })).rejects.toMatchObject({ code: 'CEP_INVALID', statusCode: 400 });
    await expect(lookupCep('01001000', { fetch: fetcher, providers: [{ name: 'viacep', urlTemplate: 'http://viacep.provedor.test/ws/{cep}/json/' }] })).rejects.toMatchObject({ code: 'CEP_PROVIDER_UNAVAILABLE', statusCode: 502 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('todos lentos: 504; cache só de sucesso', async () => {
    vi.useFakeTimers();
    const slow = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const cache = new CepLookupCache();
    const promise = lookupCep('01001000', { fetch: slow, providers, timeoutMs: 50, cache });
    const assertion = expect(promise).rejects.toMatchObject({ code: 'CEP_PROVIDER_TIMEOUT', statusCode: 504 });
    await vi.advanceTimersByTimeAsync(200);
    await assertion;
    vi.useRealTimers();
    const ok = vi.fn<typeof fetch>(async () => Response.json({ cep: '01001000', logradouro: 'Praça da Sé', bairro: 'Sé', localidade: 'São Paulo', uf: 'SP' }));
    await lookupCep('01001000', { fetch: ok, providers, cache });
    const cached = await lookupCep('01001000', { fetch: ok, providers, cache });
    expect(ok).toHaveBeenCalledTimes(1);
    expect(cached.provider).toBe('cache');
  });
});
