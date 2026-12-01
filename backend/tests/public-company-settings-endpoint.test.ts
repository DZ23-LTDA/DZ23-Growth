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

describe('Public company settings endpoint', () => {
  it('returns an empty safe settings object when no settings were saved yet', async () => {
    const context = await buildTestApp();
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/companies/company-1/settings',
      headers: { authorization: `Bearer ${signed}` },
    });

    await context.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        tenantId: 'tenant_1',
        companyId: 'company-1',
      },
    });
  });

  it('persists company settings using only the allowed fields', async () => {
    const context = await buildTestApp();
    const signed = await token();
    const update = await context.app.inject({
      method: 'PATCH',
      url: '/api/companies/company-1/settings',
      headers: { authorization: `Bearer ${signed}` },
      payload: {
        cnpj: '11.222.333/0001-81',
        legalName: 'DZ23 Tecnologia Ltda',
        tradeName: 'DZ23',
        stateRegistration: '123456789',
        municipalRegistration: '987654',
        taxRegime: 'simples_nacional',
        legalNature: 'Sociedade Empresária Limitada',
        cnae: '6201-5/01',
        registrationStatus: 'ATIVA',
        segment: 'SaaS B2B',
        phone: '+55 61 98100-3000',
        email: 'contato@dz23.com.br',
        website: 'https://www.dz23.com.br',
        address: 'QD 71 CJ B ST 09',
        addressNumber: '10',
        complement: 'Sala 2',
        neighborhood: 'Centro',
        postalCode: '72900000',
        city: 'Aguas Lindas de Goias',
        state: 'GO',
        country: 'Brasil',
        businessHours: 'Seg-Sex 9h as 18h',
      },
    });
    const read = await context.app.inject({
      method: 'GET',
      url: '/api/companies/company-1/settings',
      headers: { authorization: `Bearer ${signed}` },
    });

    await context.close();

    expect(update.statusCode).toBe(200);
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({
      data: {
        cnpj: '11.222.333/0001-81',
        legalName: 'DZ23 Tecnologia Ltda',
        tradeName: 'DZ23',
        taxRegime: 'simples_nacional',
        postalCode: '72900000',
        email: 'contato@dz23.com.br',
        website: 'https://www.dz23.com.br',
        city: 'Aguas Lindas de Goias',
      },
    });
    expect(JSON.stringify(read.json())).not.toContain(signed);
  });

  it('rejects unexpected fields instead of storing ungoverned profile data', async () => {
    const context = await buildTestApp();
    const signed = await token();
    const response = await context.app.inject({
      method: 'PATCH',
      url: '/api/companies/company-1/settings',
      headers: { authorization: `Bearer ${signed}` },
      payload: {
        name: 'Should not be patched here',
      },
    });

    await context.close();

    expect(response.statusCode).toBe(400);
  });

  it('rejects settings access for companies outside the authenticated membership', async () => {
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
      url: '/api/companies/company-2/settings',
      headers: { authorization: `Bearer ${signed}` },
    });

    await context.close();

    expect(response.statusCode).toBe(403);
  });
});
