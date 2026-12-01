import { describe, expect, it, vi } from 'vitest';

import type * as PublicNetworkFetch from '../api/src/security/public-network-fetch.js';

// O provedor é sempre falso: `fetchPinnedPublicUrl` (a saída de rede da consulta) é trocado por um
// `vi.fn` aqui, então nenhum teste sai para a BrasilAPI real. O resto do módulo fica o original.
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

const endpoint = '/api/lookups/cnpj/11222333000181';

function providerPayload(cnpj = '11222333000181') {
  return {
    cnpj,
    razao_social: 'Oficina do Bairro Ltda',
    cnae_fiscal: 4520001,
    cnae_fiscal_descricao: 'Serviços de manutenção e reparação mecânica de veículos automotores',
    cnaes_secundarios: [],
    opcao_pelo_simples: false,
    opcao_pelo_mei: false,
  };
}

async function buildContext(fetcher: typeof fetch) {
  providerFetch.current = fetcher;
  // A rota é a que o `buildApp` registra (via `buildTestApp`); cache e limite nascem com cada app.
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

describe('GET /api/lookups/cnpj/:cnpj (F1-A3)', () => {
  it('sem sessão responde 401 e não consulta o provedor', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(providerPayload()));
    const context = await buildContext(fetcher);

    const response = await context.app.inject({ method: 'GET', url: endpoint });
    expect(response.statusCode).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();

    await context.close();
  });

  it('com sessão devolve o CNPJ consultado com o ramo sugerido', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(providerPayload()));
    const context = await buildContext(fetcher);
    const token = await context.createToken();

    const response = await context.app.inject({ method: 'GET', url: endpoint, headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        cnpj: '11222333000181',
        legalName: 'Oficina do Bairro Ltda',
        cnaePrimary: { code: '4520001' },
        taxRegimeHint: 'nao_optante',
        branchSuggestion: { branch: 'servicos', subtype: 'assistencia_tecnica' },
      },
    });
    expect(response.headers['cache-control']).toBe('no-store');

    await context.close();
  });

  it('CNPJ com máscara e letras minúsculas na URL é aceito', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(providerPayload('12ABC34501DE35')));
    const context = await buildContext(fetcher);
    const token = await context.createToken();

    const response = await context.app.inject({
      method: 'GET',
      url: `/api/lookups/cnpj/${encodeURIComponent('12.abc.345/01de-35')}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    expect(String(fetcher.mock.calls[0]?.[0])).toMatch(/\/12ABC34501DE35$/u);

    await context.close();
  });

  it('CNPJ inválido responde 400 CNPJ_INVALID sem consultar o provedor', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(providerPayload()));
    const context = await buildContext(fetcher);
    const token = await context.createToken();

    const response = await context.app.inject({ method: 'GET', url: '/api/lookups/cnpj/11222333000182', headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'CNPJ_INVALID' } });
    expect(fetcher).not.toHaveBeenCalled();

    await context.close();
  });

  it('404 do provedor chega ao cliente com a mensagem de preenchimento manual', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('', { status: 404 }));
    const context = await buildContext(fetcher);
    const token = await context.createToken();

    const response = await context.app.inject({ method: 'GET', url: endpoint, headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      error: { code: 'CNPJ_NOT_FOUND', message: 'Não encontramos este CNPJ na base pública. Preencha os dados.' },
    });

    await context.close();
  });

  it('provedor fora do ar responde 502 com mensagem útil (não "Internal server error")', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('', { status: 503 }));
    const context = await buildContext(fetcher);
    const token = await context.createToken();

    const response = await context.app.inject({ method: 'GET', url: endpoint, headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(502);
    const body = response.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('CNPJ_PROVIDER_UNAVAILABLE');
    expect(body.error.message).toMatch(/Preencha/u);

    await context.close();
  });

  it('a 11ª chamada no minuto do mesmo usuário responde 429, mesmo em outra sessão', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(providerPayload()));
    const context = await buildContext(fetcher);
    const firstSession = await context.createToken('user-1');
    const secondSession = await context.createToken('user-1');
    const otherUser = await context.createToken('manager-1');
    const call = (token: string) => context.app.inject({ method: 'GET', url: endpoint, headers: { authorization: `Bearer ${token}` } });

    for (let index = 0; index < 10; index += 1) {
      expect((await call(index % 2 === 0 ? firstSession : secondSession)).statusCode).toBe(200);
    }
    const limited = await call(firstSession);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: 'CNPJ_RATE_LIMITED' } });
    expect(limited.headers['retry-after']).toBeDefined();
    expect((await call(secondSession)).statusCode).toBe(429);
    expect((await call(otherUser)).statusCode).toBe(200);

    await context.close();
  });
});
