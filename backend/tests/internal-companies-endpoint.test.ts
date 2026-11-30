import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type { Company, InMemoryCompanyRepositoryData } from '../api/src/companies/index.js';
import type {
  CompanyMembership,
  InMemoryMembershipRepositoryData,
  MembershipRole,
  TenantMembership,
} from '../api/src/membership/index.js';
import type { ActorRole, JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);
const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';

const companies: Company[] = [
  {
    id: 'company-1',
    tenantId: 'tenant_1',
    slug: 'company-one',
    name: 'Company One',
    status: 'active',
    type: 'services',
    createdAt: '2026-07-02T00:00:00.000Z',
    updatedAt: '2026-07-02T00:00:00.000Z',
  },
  {
    id: 'company-2',
    tenantId: 'tenant_1',
    slug: 'company-two',
    name: 'Company Two',
    status: 'active',
    type: 'commerce',
    createdAt: '2026-07-02T00:00:00.000Z',
    updatedAt: '2026-07-02T00:00:00.000Z',
  },
  {
    id: 'company-other',
    tenantId: 'tenant_2',
    slug: 'other',
    name: 'Other Tenant',
    status: 'active',
    type: 'services',
    createdAt: '2026-07-02T00:00:00.000Z',
    updatedAt: '2026-07-02T00:00:00.000Z',
  },
];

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

function membershipData(role: MembershipRole, companyIds = ['company-1']): InMemoryMembershipRepositoryData {
  const tenantMemberships: TenantMembership[] = [
    {
      actorId: `${role}-1`,
      tenantId: 'tenant_1',
      role,
      status: 'active',
    },
  ];
  const companyMemberships: CompanyMembership[] = companyIds.map((companyId) => ({
    actorId: `${role}-1`,
    tenantId: 'tenant_1',
    companyId,
    role,
    status: 'active',
  }));

  return { tenantMemberships, companyMemberships };
}

function companiesData(): InMemoryCompanyRepositoryData {
  return { companies };
}

describe('Internal companies context endpoint', () => {
  it('does not register in production even when flag is true', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'production',
      INTERNAL_ROUTES_ENABLED: 'true',
      INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS: 'production,test,development',
    });
    const response = await context.app.inject('/api/internal/companies/company-1/context');

    expect(response.statusCode).toBe(404);
    await context.close();
  });

  it('does not register in test without flag', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'false',
    });
    const response = await context.app.inject('/api/internal/companies/company-1/context');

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
      url: '/api/internal/companies/company-1/context',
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
      url: '/api/internal/companies/company-1/context',
      headers: { 'x-internal-service-token': internalServiceToken },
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
      {
        membershipFallbackData: { tenantMemberships: [], companyMemberships: [] },
        companiesFallbackData: companiesData(),
      },
    );
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/internal/companies/company-1/context',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
    await context.close();
  });

  it('lets a read-only actor read the company context', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        membershipFallbackData: membershipData('viewer'),
        companiesFallbackData: companiesData(),
      },
    );
    const signed = await token('viewer');
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/internal/companies/company-1/context',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
    });

    // O papel `viewer` era negado aqui apenas porque o avaliador RBAC não tinha
    // ramo para ele e negava tudo — inclusive `company:read`, que o próprio
    // login já declarava. Corrigido em 2026-08-23 por decisão do dono.
    expect(response.statusCode).toBe(200);
    await context.close();
  });

  it('rejects company outside tenant', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        membershipFallbackData: membershipData('manager', ['company-other']),
        companiesFallbackData: companiesData(),
      },
    );
    const signed = await token('manager', {
      allowedCompanyIds: [{ companyId: 'company-other', tenantId: 'tenant_1' }],
    });
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/internal/companies/company-other/context',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'TENANT_CROSS_ACCESS_DENIED' });
    await context.close();
  });

  it('rejects company outside membership', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        membershipFallbackData: membershipData('manager', ['company-1']),
        companiesFallbackData: companiesData(),
      },
    );
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/internal/companies/company-2/context',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'AUTH_PERMISSION_DENIED' });
    await context.close();
  });

  it('returns safe company context for a valid company', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        membershipFallbackData: membershipData('manager'),
        companiesFallbackData: companiesData(),
      },
    );
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/internal/companies/company-1/context',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
    });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        tenantId: 'tenant_1',
        companyId: 'company-1',
        company: {
          id: 'company-1',
          slug: 'company-one',
          status: 'active',
        },
        access: {
          actorId: 'manager-1',
          role: 'manager',
        },
      },
    });
    expect(JSON.stringify(body)).not.toContain('authorization');
    expect(JSON.stringify(body)).not.toContain(internalServiceToken);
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
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        membershipFallbackData: membershipData('viewer'),
        companiesFallbackData: companiesData(),
      },
    );
    const signed = await token('viewer');
    const response = await context.app.inject({
      method: 'GET',
      // Empresa da qual este ator não é membro: o avaliador nega com
      // RBAC_COMPANY_MISMATCH e produz o erro que este teste inspeciona.
      url: '/api/internal/companies/company-de-outro-tenant/context',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
        cookie: 'session=secret-value',
      },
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
