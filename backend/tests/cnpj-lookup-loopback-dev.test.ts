import { afterEach, describe, expect, it, vi } from 'vitest';

import { JwtTokenIssuer } from '../api/src/auth/index.js';
import { loadEnv } from '../api/src/config/env.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

/*
 * F1-J2: o teste ponta a ponta do primeiro uso roda o backend local contra um servidor de CNPJ
 * falso em https://127.0.0.1. A saída normal (`fetchPinnedPublicUrl`) recusa endereço que não é
 * público, como deve. A exceção é explícita (CNPJ_LOOKUP_ALLOW_LOOPBACK=true), nunca em produção,
 * só para URL de loopback e continua exigindo https. Aqui nada sai da máquina: o `fetch` global é
 * trocado por um `vi.fn` e a recusa do caminho normal acontece antes de abrir conexão.
 */
const STUB_BASE_URL = 'https://127.0.0.1:59443/api/cnpj/v1';
const CNPJ = '11222333000181';

function providerPayload() {
  return {
    cnpj: CNPJ,
    razao_social: 'Mercadinho do Teste Ltda',
    cnae_fiscal: 4712100,
    cnae_fiscal_descricao: 'Comércio varejista de mercadorias em geral - minimercados',
    cnaes_secundarios: [],
    opcao_pelo_simples: true,
    opcao_pelo_mei: false,
  };
}

async function buildContext(overrides: NodeJS.ProcessEnv) {
  const context = await buildTestApp(overrides);
  const issuer = new JwtTokenIssuer(createJwtAuthConfig(context.config));
  const session = await context.sessions.createSession({
    userId: 'user-1',
    tenantId: 'tenant_1',
    companyIds: ['company-1'],
    role: 'manager',
    metadata: {},
    expiresAt: '2099-08-01T00:00:00.000Z',
  });
  const token = await issuer.issueAccessToken({ session, allowedRoles: ['manager'] });
  return { ...context, token };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CNPJ_LOOKUP_ALLOW_LOOPBACK (F1-J2: stub local de CNPJ fora de produção)', () => {
  it('vem desligada por padrão', () => {
    expect(loadEnv(validEnv()).CNPJ_LOOKUP_ALLOW_LOOPBACK).toBe(false);
  });

  it('é recusada em produção', () => {
    expect(() => loadEnv(validEnv({
      NODE_ENV: 'production',
      CNPJ_LOOKUP_ALLOW_LOOPBACK: 'true',
      CNPJ_LOOKUP_BASE_URL: STUB_BASE_URL,
    }))).toThrow('CNPJ_LOOKUP_ALLOW_LOOPBACK_FORBIDDEN_IN_PRODUCTION');
  });

  it('só vale para URL de loopback', () => {
    expect(() => loadEnv(validEnv({
      NODE_ENV: 'development',
      CNPJ_LOOKUP_ALLOW_LOOPBACK: 'true',
      CNPJ_LOOKUP_BASE_URL: 'https://brasilapi.com.br/api/cnpj/v1',
    }))).toThrow('CNPJ_LOOKUP_ALLOW_LOOPBACK_REQUIRES_LOOPBACK_URL');
  });

  it('não afrouxa o https: http em loopback continua recusado', () => {
    expect(() => loadEnv(validEnv({
      NODE_ENV: 'development',
      CNPJ_LOOKUP_ALLOW_LOOPBACK: 'true',
      CNPJ_LOOKUP_BASE_URL: 'http://127.0.0.1:59443/api/cnpj/v1',
    }))).toThrow('CNPJ_LOOKUP_BASE_URL must use https');
  });

  it('aceita https em 127.0.0.1, localhost e ::1 fora de produção', () => {
    for (const url of [STUB_BASE_URL, 'https://localhost:59443/cnpj', 'https://[::1]:59443/cnpj']) {
      const env = loadEnv(validEnv({ NODE_ENV: 'development', CNPJ_LOOKUP_ALLOW_LOOPBACK: 'true', CNPJ_LOOKUP_BASE_URL: url }));
      expect(env.CNPJ_LOOKUP_ALLOW_LOOPBACK).toBe(true);
    }
  });

  it('desligada: URL de loopback é recusada pela saída de rede pública (502, sem conexão)', async () => {
    const globalFetch = vi.fn<typeof fetch>(async () => Response.json(providerPayload()));
    vi.stubGlobal('fetch', globalFetch);
    const context = await buildContext({ CNPJ_LOOKUP_BASE_URL: STUB_BASE_URL });

    const response = await context.app.inject({
      method: 'GET',
      url: `/api/lookups/cnpj/${CNPJ}`,
      headers: { authorization: `Bearer ${context.token}` },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ error: { code: 'CNPJ_PROVIDER_UNAVAILABLE' } });
    expect(globalFetch).not.toHaveBeenCalled();

    await context.close();
  });

  it('ligada fora de produção: consulta o stub local em https e devolve o ramo sugerido', async () => {
    const globalFetch = vi.fn<typeof fetch>(async () => Response.json(providerPayload()));
    vi.stubGlobal('fetch', globalFetch);
    const context = await buildContext({ CNPJ_LOOKUP_BASE_URL: STUB_BASE_URL, CNPJ_LOOKUP_ALLOW_LOOPBACK: 'true' });

    const response = await context.app.inject({
      method: 'GET',
      url: `/api/lookups/cnpj/${CNPJ}`,
      headers: { authorization: `Bearer ${context.token}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      data: { cnpj: CNPJ, cnaePrimary: { code: '4712100' }, branchSuggestion: { branch: 'comercio' } },
    });
    expect(globalFetch).toHaveBeenCalledTimes(1);
    expect(String(globalFetch.mock.calls[0]?.[0])).toBe(`${STUB_BASE_URL}/${CNPJ}`);
    expect(globalFetch.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });

    await context.close();
  });
});
