import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);

async function token(payload: Partial<JwtClaimsPayload> = {}, subject = 'manager-1'): Promise<string> {
  return new SignJWT({
    tenantId: 'tenant_1',
    // F1-FIX14: gravar dados da empresa exige settings.edit; o gerente tem o perfil de administrador.
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    ...payload,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(subject)
    .setIssuedAt(payload.iat ?? now)
    .setExpirationTime(payload.exp ?? now + 3600)
    .sign(new TextEncoder().encode(secret));
}

describe('Public companies endpoint', () => {
  it('lists companies from the real companies service using the authenticated tenant scope', async () => {
    const context = await buildTestApp({}, {
      companiesFallbackData: {
        companies: [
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
        ],
      },
    });

    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/companies',
      headers: { authorization: `Bearer ${signed}` },
    });

    await context.close();

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.success).toBe(true);
    expect(body.data.total).toBe(1);
    expect(body.data.items).toEqual([
      expect.objectContaining({
        id: 'company-1',
        name: 'Company One',
        slug: 'company-one',
        branding: expect.objectContaining({ brandName: 'Company One' }),
      }),
    ]);
    expect(JSON.stringify(body)).not.toContain('company-two');
  });

  it('rejects direct access to companies outside the authenticated membership', async () => {
    const context = await buildTestApp({}, {
      companiesFallbackData: {
        companies: [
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
        ],
      },
    });

    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/companies/company-2',
      headers: { authorization: `Bearer ${signed}` },
    });

    await context.close();

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'AUTH_PERMISSION_DENIED' });
  });

  it('updates the canonical company profile for an allowed company', async () => {
    const context = await buildTestApp({}, {
      companiesFallbackData: {
        companies: [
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
        ],
      },
    });

    const signed = await token();
    const response = await context.app.inject({
      method: 'PATCH',
      url: '/api/companies/company-1',
      headers: { authorization: `Bearer ${signed}` },
      payload: {
        name: 'DZ23 Growth Command Center',
      },
    });
    const readBack = await context.app.inject({
      method: 'GET',
      url: '/api/companies/company-1',
      headers: { authorization: `Bearer ${signed}` },
    });

    await context.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        id: 'company-1',
        name: 'DZ23 Growth Command Center',
        branding: {
          brandName: 'DZ23 Growth Command Center',
        },
      },
    });
    expect(readBack.json().data.name).toBe('DZ23 Growth Command Center');
  });
});
