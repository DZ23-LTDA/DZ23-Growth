import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import {
  InMemoryAiMemoryAuditRepository,
  memoryOwner,
} from '../api/src/ai/memory/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { buildTestApp } from './helpers/app.js';

import type {
  AiMemorySearchResult,
  QdrantAdapterHealth,
  QdrantClientAdapter,
  SearchInput,
} from '../api/src/ai/memory/index.js';
import type { ActorRole, JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);
const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';

const searchPayload = {
  tenantId: 'tenant_1',
  companyId: 'company-1',
  module: 'products',
  query: 'servicos de barba premium',
  topK: 1,
  scoreThreshold: 0.7,
};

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

class FakeSearchQdrantAdapter implements QdrantClientAdapter {
  searches: SearchInput[] = [];

  async health(): Promise<QdrantAdapterHealth> {
    return {
      status: 'connected',
      provider: 'qdrant',
      checkedAt: new Date().toISOString(),
    };
  }

  async collectionExists(): Promise<boolean> {
    return true;
  }

  async createCollection(): Promise<void> {
    return Promise.resolve();
  }

  async upsertDocument(): Promise<void> {
    return Promise.resolve();
  }

  async deleteDocument(): Promise<void> {
    return Promise.resolve();
  }

  async search(input: SearchInput): Promise<AiMemorySearchResult[]> {
    this.searches.push(input);

    return [
      {
        id: 'memory-result-1',
        score: 0.95,
        content: 'Pacote premium com barba e cabelo.',
        metadata: { source: 'test', ...memoryOwner('tenant_1', 'company-1') },
      },
    ];
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

function tenantContext() {
  return createTenantContext({
    identity: { tenantId: 'tenant_1', companyId: 'company-1' },
    scope: 'company',
    source: 'request_context',
    policy: { allowedCompanyIds: ['company-1'] },
  });
}

describe('Internal AI memory search endpoint', () => {
  it('does not register the endpoint in production even when flag is true', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'production',
      INTERNAL_ROUTES_ENABLED: 'true',
      INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS: 'production,test,development',
    });
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/ai-memory/search',
      payload: searchPayload,
    });

    expect(response.statusCode).toBe(404);
    await context.close();
  });

  it('does not register the endpoint in test without flag', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'false',
    });
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/ai-memory/search',
      payload: searchPayload,
    });

    expect(response.statusCode).toBe(404);
    await context.close();
  });

  it('registers in test with flag and requires internal service token first', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/ai-memory/search',
      headers: { authorization: `Bearer ${signed}` },
      payload: searchPayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'INTERNAL_SERVICE_AUTH_REQUIRED' });
    await context.close();
  });

  it('requires user JWT after service token', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/ai-memory/search',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload: searchPayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
    await context.close();
  });

  it('rejects JWT without membership', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      { membershipFallbackData: { tenantMemberships: [], companyMemberships: [] } },
    );
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/ai-memory/search',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
      payload: searchPayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
    await context.close();
  });

  it('rejects authenticated actor without ai memory read permission', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const signed = await token('viewer');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/ai-memory/search',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
      payload: searchPayload,
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'AUTH_PERMISSION_DENIED' });
    await context.close();
  });

  it('reaches the structural handler with service token, JWT, membership, RBAC and tenant context', async () => {
    const adapter = new FakeSearchQdrantAdapter();
    const auditRepository = new InMemoryAiMemoryAuditRepository();
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        aiMemoryAdapter: adapter,
        aiMemoryAuditRepository: auditRepository,
      },
    );
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/ai-memory/search',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
        'user-agent': 'Internal Search Test',
      },
      payload: searchPayload,
    });
    const body = response.json();
    const events = await auditRepository.listByTenant(tenantContext(), 'tenant_1');
    const completed = events.find((event) => event.action === 'memory_search_completed');

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: [
        {
          id: 'memory-result-1',
          score: 0.95,
        },
      ],
    });
    expect(adapter.searches[0]?.collectionName).toContain('tenant_1_products');
    expect(completed?.payload).toMatchObject({
      requestId: body.requestId,
      userId: 'manager-1',
      actorRole: 'manager',
      tenantId: 'tenant_1',
      companyId: 'company-1',
      resultCount: 1,
    });

    await context.close();
  });

  it('rejects divergent tenant payload before reaching Qdrant', async () => {
    const adapter = new FakeSearchQdrantAdapter();
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      { aiMemoryAdapter: adapter },
    );
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/ai-memory/search',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
      payload: {
        ...searchPayload,
        tenantId: 'tenant_2',
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'TENANT_CROSS_ACCESS_DENIED' });
    expect(adapter.searches).toHaveLength(0);
    await context.close();
  });

  it('does not leak tokens, headers or secrets in errors', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const signed = await token('viewer');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/ai-memory/search',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
        cookie: 'session=secret-value',
      },
      payload: searchPayload,
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(403);
    expect(serialized).not.toContain(signed);
    expect(serialized).not.toContain(internalServiceToken);
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('authorization');
    await context.close();
  });
});
