import { SignJWT } from 'jose';
import { afterAll, describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { setPlatformAggregateRepository } from '../api/src/routes/platform/platform-aggregate.repository.js';
import { maskContact, toPlatformAggregate } from '../api/src/routes/platform/platform-aggregate.service.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type {
  PlatformAggregateRepository,
  PlatformAggregateRow,
} from '../api/src/routes/platform/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);

const ORIGENS = ['core'] as const;

const RAW_PHONE_CORE = '+55 11 98765-4321';

const ROWS: readonly PlatformAggregateRow[] = [
  {
    origem: 'core',
    id: 'tenant-1',
    tenantId: 'tenant-1',
    nome: 'Organização Alfa',
    vertical: 'core',
    status: 'active',
    contatoTelefone: null,
    servicos: 0,
    profissionais: 0,
  },
  {
    origem: 'core',
    id: 'tenant-2',
    tenantId: 'tenant-2',
    nome: 'Organização Beta',
    vertical: 'core',
    status: 'trial',
    contatoTelefone: RAW_PHONE_CORE,
    servicos: 0,
    profissionais: 0,
  },
];

async function token(subject: string, payload: Partial<JwtClaimsPayload> = {}): Promise<string> {
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'platform_owner',
    allowedRoles: ['platform_owner'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    isPlatformActor: true,
    amr: ['webauthn'],
    auth_time: now,
    ...payload,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(subject)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode(secret));
}

let compartilhado: Awaited<ReturnType<typeof buildTestApp>> | undefined;

afterAll(async () => {
  await compartilhado?.close();
  compartilhado = undefined;
});

async function aggregateRequest(
  options: { bearer?: string; repository?: PlatformAggregateRepository } = {},
) {
  compartilhado ??= await buildTestApp();
  setPlatformAggregateRepository(
    compartilhado.app,
    options.repository ?? {
      loadSnapshot: async () => ({
        rows: [...ROWS],
        availability: { core: 'available' },
      }),
    },
  );

  return compartilhado.app.inject({
    method: 'GET',
    url: '/api/platform/aggregate',
    headers: options.bearer ? { authorization: `Bearer ${options.bearer}` } : {},
  });
}

describe('GET /api/platform/aggregate — autorização', () => {
  it('responde 401 sem token', async () => {
    const response = await aggregateRequest();

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('responde 403 para tenant_owner', async () => {
    const response = await aggregateRequest({
      bearer: await token('tenant_owner-1', {
        role: 'tenant_owner',
        allowedRoles: ['tenant_owner'],
        isPlatformActor: false,
      }),
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'AUTH_PERMISSION_DENIED' });
  });

  it('responde 403 para operador de empresa', async () => {
    const response = await aggregateRequest({
      bearer: await token('operator-1', {
        role: 'operator',
        allowedRoles: ['operator'],
        isPlatformActor: false,
      }),
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'AUTH_PERMISSION_DENIED' });
  });
});

describe('GET /api/platform/aggregate — agregação', () => {
  it('devolve só o produto Core, com origem literal em 100% das linhas', async () => {
    const response = await aggregateRequest({ bearer: await token('platform_owner-1') });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      data: {
        produtos: Array<{ origem: string; label: string; total: number; lojas: Array<Record<string, unknown>> }>;
        meta: { geradoEm: string; fonte: string; filtros: string[] };
      };
    };

    const produtos = body.data.produtos;
    expect(produtos.map((produto) => produto.origem)).toEqual([...ORIGENS]);
    expect(produtos.map((produto) => produto.total)).toEqual([2]);
    expect(produtos[0]?.label).toBe('Core');

    const linhas = produtos.flatMap((produto) => produto.lojas);
    expect(linhas).toHaveLength(2);

    for (const produto of produtos) {
      for (const linha of produto.lojas) {
        expect(linha.origem).toBe(produto.origem);
        expect(ORIGENS).toContain(linha.origem);
      }
    }

    expect(body.data.meta.fonte).toBe('server');
    expect(Number.isNaN(Date.parse(body.data.meta.geradoEm))).toBe(false);
    expect(body.data.meta.filtros.length).toBeGreaterThan(0);
  });

  it('carrega tenant, nome, vertical, status e contagens por loja', async () => {
    const response = await aggregateRequest({ bearer: await token('platform_owner-1') });
    const body = response.json() as {
      data: {
        produtos: Array<{
          origem: string;
          lojas: Array<{
            origem: string;
            id: string;
            tenantId: string | null;
            nome: string;
            vertical: string;
            status: string;
            contagens: { servicos: number; profissionais: number };
          }>;
        }>;
      };
    };

    const core = body.data.produtos.find((produto) => produto.origem === 'core')?.lojas[0];
    expect(core).toMatchObject({
      id: 'tenant-1',
      tenantId: 'tenant-1',
      nome: 'Organização Alfa',
      vertical: 'core',
      status: 'active',
      contagens: { servicos: 0, profissionais: 0 },
    });

    expect(body.data.produtos.some((produto) => produto.origem !== 'core')).toBe(false);
  });

  it('não expõe nenhuma origem externa ao DZ23', async () => {
    const response = await aggregateRequest({ bearer: await token('platform_owner-1') });
    const body = response.json() as { data: { produtos: Array<{ origem: string; availability: string }>; meta: { filtros: string[] } } };

    expect(response.statusCode).toBe(200);
    expect(body.data.produtos).toEqual([expect.objectContaining({ origem: 'core', availability: 'available' })]);
    expect(body.data.meta.filtros.join(' ')).not.toMatch(/adapter|vertical/i);
  });
});

describe('GET /api/platform/aggregate — PII', () => {
  it('nunca devolve o telefone cru e mascara o contato', async () => {
    const response = await aggregateRequest({ bearer: await token('platform_owner-1') });
    const serialized = response.body;

    expect(response.statusCode).toBe(200);
    expect(serialized).not.toContain(RAW_PHONE_CORE);
    expect(serialized).not.toContain('98765');
    expect(serialized).not.toContain('@');
    expect(serialized.toLowerCase()).not.toContain('cnpj');
    expect(serialized).toContain('(**) *****-**21');
  });

  it('não cria campo de contato quando a origem não tem telefone', async () => {
    const response = await aggregateRequest({ bearer: await token('platform_owner-1') });
    const body = response.json() as {
      data: { produtos: Array<{ origem: string; lojas: Array<{ contato: string | null }> }> };
    };

    const core = body.data.produtos.find((produto) => produto.origem === 'core')?.lojas[0];
    expect(core?.contato).toBeNull();
  });
});

describe('GET /api/platform/aggregate — falha da fonte', () => {
  it('devolve 503 com código próprio quando a leitura falha', async () => {
    const response = await aggregateRequest({
      bearer: await token('platform_owner-1'),
      repository: {
        loadSnapshot: () => Promise.reject(new Error('DATABASE_UNAVAILABLE')),
      },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'PLATFORM_AGGREGATE_SOURCE_UNAVAILABLE' });
  });
});

describe('maskContact', () => {
  it('mantém apenas os dois últimos dígitos', () => {
    expect(maskContact('+55 11 98765-4321')).toBe('(**) *****-**21');
    expect(maskContact('11987654321')).toBe('(**) *****-**21');
    expect(maskContact('12345678')).toBe('••••78');
    expect(maskContact('12')).toBe('•••');
  });

  it('devolve null para ausência de contato', () => {
    expect(maskContact(null)).toBeNull();
    expect(maskContact(undefined)).toBeNull();
    expect(maskContact('')).toBeNull();
    expect(maskContact('sem número')).toBeNull();
  });
});

describe('toPlatformAggregate', () => {
  it('mantém o Core mesmo quando não há linhas', () => {
    const aggregate = toPlatformAggregate([], {
      geradoEm: '2026-11-09T00:00:00.000Z',
      availability: { core: 'available' },
    });

    expect(aggregate.produtos.map((produto) => produto.origem)).toEqual([...ORIGENS]);
    expect(aggregate.produtos.map((produto) => produto.total)).toEqual([0]);
    expect(aggregate.meta.geradoEm).toBe('2026-11-09T00:00:00.000Z');
  });

  it('preserva a origem de cada linha no nível da loja', () => {
    const aggregate = toPlatformAggregate(ROWS, {
      geradoEm: '2026-11-09T00:00:00.000Z',
      availability: { core: 'available' },
    });

    expect(aggregate.produtos.flatMap((produto) => produto.lojas).map((linha) => linha.origem)).toEqual(['core', 'core']);
  });
});
