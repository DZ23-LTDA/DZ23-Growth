import { describe, expect, it, vi } from 'vitest';

import type * as PublicNetworkFetch from '../api/src/security/public-network-fetch.js';

// O provedor é sempre falso: `fetchPinnedPublicUrl` é trocado por um `vi.fn`, então nenhum teste
// sai para a BrasilAPI ou o ViaCEP reais.
const { providerFetch } = vi.hoisted(() => ({ providerFetch: { current: undefined as typeof fetch | undefined } }));

vi.mock('../api/src/security/public-network-fetch.js', async (importOriginal) => {
  const original = await importOriginal<typeof PublicNetworkFetch>();
  return {
    ...original,
    fetchPinnedPublicUrl: (input: string | URL, init?: RequestInit) => {
      if (!providerFetch.current) throw new Error('teste sem fetch falso do provedor');
      return providerFetch.current(input, init);
    },
  };
});

import { JwtTokenIssuer } from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

async function buildContext(fetcher: typeof fetch) {
  providerFetch.current = fetcher;
  const context = await buildTestApp();
  const issuer = new JwtTokenIssuer(createJwtAuthConfig(context.config));
  const createToken = async (userId = 'user-1') => {
    const session = await context.sessions.createSession({
      userId,
      tenantId: 'tenant_1',
      companyIds: ['company-1'],
      role: 'manager',
      metadata: {},
      expiresAt: '2099-08-01T00:00:00.000Z',
    });
    return issuer.issueAccessToken({ session, allowedRoles: ['manager'] });
  };
  return { ...context, createToken };
}

describe('GET /api/lookups/holidays/:year (F1-FIX6 item 1)', () => {
  it('sem sessão responde 401 e não consulta o provedor', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([]));
    const context = await buildContext(fetcher);
    const response = await context.app.inject({ method: 'GET', url: '/api/lookups/holidays/2027' });
    expect(response.statusCode).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
    await context.close();
  });

  it('com sessão devolve os feriados do ano pela BrasilAPI, com cache por ano', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([{ date: '2027-04-21', name: 'Tiradentes', type: 'national' }]));
    const context = await buildContext(fetcher);
    const token = await context.createToken();
    const call = () => context.app.inject({ method: 'GET', url: '/api/lookups/holidays/2027', headers: { authorization: `Bearer ${token}` } });

    const response = await call();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ success: true, data: [{ date: '2027-04-21', name: 'Tiradentes', type: 'national' }] });
    expect(String(fetcher.mock.calls[0]?.[0])).toBe('https://brasilapi.com.br/api/feriados/v1/2027');
    expect((await call()).statusCode).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await context.close();
  });

  it('ano inválido: 400 HOLIDAYS_INVALID_YEAR; provedor fora do ar: 502 com mensagem útil', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('', { status: 503 }));
    const context = await buildContext(fetcher);
    const token = await context.createToken();
    const invalid = await context.app.inject({ method: 'GET', url: '/api/lookups/holidays/20x7', headers: { authorization: `Bearer ${token}` } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: { code: 'HOLIDAYS_INVALID_YEAR' } });
    const down = await context.app.inject({ method: 'GET', url: '/api/lookups/holidays/2027', headers: { authorization: `Bearer ${token}` } });
    expect(down.statusCode).toBe(502);
    expect(down.json()).toMatchObject({ error: { code: 'HOLIDAYS_PROVIDER_UNAVAILABLE' } });
    expect((down.json() as { error: { message: string } }).error.message).toMatch(/feriados/u);
    await context.close();
  });
});

describe('GET /api/lookups/cep/:cep (F1-FIX6 item 1)', () => {
  it('sem sessão responde 401 e não consulta o provedor', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({}));
    const context = await buildContext(fetcher);
    const response = await context.app.inject({ method: 'GET', url: '/api/lookups/cep/01001000' });
    expect(response.statusCode).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
    await context.close();
  });

  it('com sessão devolve o endereço pelo ViaCEP', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ cep: '01001-000', logradouro: 'Praça da Sé', bairro: 'Sé', localidade: 'São Paulo', uf: 'SP', ibge: '3550308' }));
    const context = await buildContext(fetcher);
    const token = await context.createToken();
    const response = await context.app.inject({ method: 'GET', url: '/api/lookups/cep/01001-000', headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ data: { cep: '01001000', street: 'Praça da Sé', city: 'São Paulo', state: 'SP', provider: 'viacep' } });
    expect(String(fetcher.mock.calls[0]?.[0])).toBe('https://viacep.com.br/ws/01001000/json/');
    await context.close();
  });

  it('a 31ª consulta do mesmo usuário no minuto responde 429', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ cep: '01001000', logradouro: 'Praça da Sé', bairro: 'Sé', localidade: 'São Paulo', uf: 'SP' }));
    const context = await buildContext(fetcher);
    const token = await context.createToken();
    const call = () => context.app.inject({ method: 'GET', url: '/api/lookups/cep/01001000', headers: { authorization: `Bearer ${token}` } });
    for (let index = 0; index < 30; index += 1) expect((await call()).statusCode).toBe(200);
    const limited = await call();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: 'CEP_RATE_LIMITED' } });
    await context.close();
  });
});
