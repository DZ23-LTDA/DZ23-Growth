import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type {
  CompanyMembership,
  InMemoryMembershipRepositoryData,
  MembershipRole,
  TenantMembership,
} from '../api/src/membership/index.js';
import type { ActorRole, JwtClaimsPayload } from '../api/src/security/index.js';
import type { InMemoryUserRepositoryData, User } from '../api/src/users/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);
const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';
const endpoint = '/api/internal/users/me/context';

async function token(role: ActorRole, payload: Partial<JwtClaimsPayload> = {}): Promise<string> {
  return new SignJWT({
    tenantId: 'tenant_1',
    role,
    allowedRoles: [role],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    ...payload,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(payload.sub ?? `${role}-1`)
    .setIssuedAt(payload.iat ?? now)
    .setExpirationTime(payload.exp ?? now + 3600)
    .sign(new TextEncoder().encode(secret));
}

function userData(actorId: string, status: User['status'] = 'active'): InMemoryUserRepositoryData {
  return {
    users: [{
      id: actorId,
      email: `${actorId}@dz23.com.br`,
      status,
      profile: { displayName: `Name ${actorId}` },
      createdAt: '2026-07-02T00:00:00.000Z',
      updatedAt: '2026-07-02T00:00:00.000Z',
    }],
  };
}

function membershipData(role: MembershipRole, actorId = `${role}-1`): InMemoryMembershipRepositoryData {
  const tenantMemberships: TenantMembership[] = [{
    actorId,
    tenantId: 'tenant_1',
    role,
    status: 'active',
  }];
  const companyMemberships: CompanyMembership[] = [{
    actorId,
    tenantId: 'tenant_1',
    companyId: 'company-1',
    role,
    status: 'active',
  }];

  return { tenantMemberships, companyMemberships };
}

describe('Internal users me context endpoint', () => {
  it('does not register in production even when flag is true', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'production',
      INTERNAL_ROUTES_ENABLED: 'true',
      INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS: 'production,test,development',
    });
    const response = await context.app.inject(endpoint);

    expect(response.statusCode).toBe(404);
    await context.close();
  });

  it('does not register in test without flag', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'false',
    });
    const response = await context.app.inject(endpoint);

    expect(response.statusCode).toBe(404);
    await context.close();
  });

  it('registers with flag and requires internal service token first', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'GET',
      url: endpoint,
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'INTERNAL_SERVICE_AUTH_REQUIRED' });
    await context.close();
  });

  it('requires JWT after service token', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const response = await context.app.inject({
      method: 'GET',
      url: endpoint,
      headers: { 'x-internal-service-token': internalServiceToken },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
    await context.close();
  });

  it('rejects JWT without user', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        usersFallbackData: { users: [] },
        membershipFallbackData: membershipData('manager'),
      },
    );
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'GET',
      url: endpoint,
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_USER_NOT_FOUND' });
    await context.close();
  });

  it('rejects suspended and blocked users', async () => {
    for (const status of ['suspended', 'blocked'] as const) {
      const context = await buildTestApp(
        {
          NODE_ENV: 'test',
          INTERNAL_ROUTES_ENABLED: 'true',
        },
        {
          usersFallbackData: userData('manager-1', status),
          membershipFallbackData: membershipData('manager'),
        },
      );
      const signed = await token('manager');
      const response = await context.app.inject({
        method: 'GET',
        url: endpoint,
        headers: {
          authorization: `Bearer ${signed}`,
          'x-internal-service-token': internalServiceToken,
        },
      });

      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({
        code: status === 'blocked' ? 'AUTH_USER_BLOCKED' : 'AUTH_USER_INACTIVE',
      });
      await context.close();
    }
  });

  it('rejects JWT without membership', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        usersFallbackData: userData('manager-1'),
        membershipFallbackData: { tenantMemberships: [], companyMemberships: [] },
      },
    );
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'GET',
      url: endpoint,
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
    await context.close();
  });

  it('lets a read-only actor read its own context', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        usersFallbackData: userData('viewer-1'),
        membershipFallbackData: membershipData('viewer'),
      },
    );
    const signed = await token('viewer');
    const response = await context.app.inject({
      method: 'GET',
      url: endpoint,
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
    });

    // O endpoint é `/api/internal/users/me/context`: o próprio contexto de quem
    // chama. O papel `viewer` era usado aqui como exemplo de "sem permissão"
    // porque o avaliador RBAC não tinha ramo para ele e negava tudo — inclusive
    // ler os próprios dados, o que é um defeito e não uma política. Corrigido em
    // 2026-08-23 por decisão do dono: somente leitura passa a ler.
    expect(response.statusCode).toBe(200);
    await context.close();
  });

  it('returns safe user context when every guard passes', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        usersFallbackData: userData('manager-1'),
        membershipFallbackData: membershipData('manager'),
      },
    );
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'GET',
      url: endpoint,
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
    });
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        userId: 'manager-1',
        name: 'Name manager-1',
        status: 'active',
        tenantId: 'tenant_1',
        companyIds: ['company-1'],
        effectiveRole: 'manager',
        requestId: expect.any(String),
      },
      requestId: body.data.requestId,
    });
    expect(serialized).not.toContain('manager-1@dz23.com.br');
    expect(serialized).not.toContain('authorization');
    expect(serialized).not.toContain(internalServiceToken);
    await context.close();
  });

  it('keeps health and version endpoints public', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });

    for (const url of ['/api/health', '/api/live', '/api/ready', '/api/version']) {
      const response = await context.app.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);
    }

    await context.close();
  });

  it('does not leak token or secrets in errors', async () => {
    // A resposta de erro aqui é 401: nenhum papel autenticado carece mais de
    // `user:read:self`, porque o `viewer` — usado antes para provocar o 403 —
    // era negado apenas por não ter ramo no avaliador RBAC, defeito corrigido em
    // 2026-08-23. O que este teste protege continua sendo o mesmo e continua
    // valendo: nenhum corpo de erro pode carregar o token, o segredo de serviço
    // ou o cookie de sessão.
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        usersFallbackData: userData('viewer-1'),
        membershipFallbackData: membershipData('viewer'),
      },
    );
    const signed = await token('viewer', {
      allowedCompanyIds: [{ companyId: 'company-fora-da-associacao', tenantId: 'tenant_1' }],
    });

    const response = await context.app.inject({
      method: 'GET',
      url: endpoint,
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
        cookie: 'session=secret-value',
      },
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(serialized).not.toContain(signed);
    expect(serialized).not.toContain(internalServiceToken);
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('authorization');
    await context.close();
  });
});
