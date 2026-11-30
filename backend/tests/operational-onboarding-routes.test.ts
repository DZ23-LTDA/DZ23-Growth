import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { InMemoryOperationalOnboardingWriter } from '../api/src/operational-onboarding/index.js';
import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { InMemoryMembershipRepositoryData } from '../api/src/membership/index.js';

const payload = {
  companyName: 'Empresa Real',
  businessType: 'comercio' as const,
  settings: { phone: '11999999999', segment: 'Comércio' },
  requestedModules: ['CRM', 'WhatsApp'],
  wantsSofia: false,
  skill: 'Comércio',
  offeringDescription: 'Venda de produtos no balcão',
  teamSize: '2-5' as const,
  channels: ['WhatsApp', 'Chat'] as const,
  billingMethods: ['PIX', 'Cartão'] as const,
  attendance: 'hibrido' as const,
  hours: 'Seg-Sex 09h-18h',
};

const onboardingMembershipData: InMemoryMembershipRepositoryData = {
  tenantMemberships: [
    { actorId: 'manager-1', tenantId: 'tenant_1', role: 'manager', status: 'active' },
  ],
  companyMemberships: [
    { actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'company_admin', status: 'active' },
  ],
};

async function token(overrides: Partial<JwtClaimsPayload> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    ...overrides,
    allowedRoles: overrides.allowedRoles ?? ['manager'],
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject('manager-1')
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

describe('operational onboarding route', () => {
  it('creates a deterministic draft plan without provisioning the company', async () => {
    const writer = new InMemoryOperationalOnboardingWriter();
    const context = await buildTestApp({}, {
      membershipFallbackData: onboardingMembershipData,
      operationalOnboardingWriter: writer,
    });
    try {
      const headers = { authorization: `Bearer ${await token()}` };
      const first = await context.app.inject({ method: 'POST', url: '/api/onboarding/operational/plan', headers, payload });
      const second = await context.app.inject({ method: 'POST', url: '/api/onboarding/operational/plan', headers, payload });
      expect(first.statusCode).toBe(200);
      expect(second.json().data).toEqual(first.json().data);
      expect(first.json().data).toMatchObject({
        id: expect.stringMatching(/^dp_[a-f0-9]{24}$/),
        status: 'DRAFT',
        rulesVersion: '2026-09-05.1',
        industryPack: { id: 'commerce', version: '2.0.0' },
      });
      expect(writer.audit).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('rejects provisioning when answers no longer match the reviewed plan', async () => {
    const writer = new InMemoryOperationalOnboardingWriter();
    const context = await buildTestApp({}, {
      membershipFallbackData: onboardingMembershipData,
      operationalOnboardingWriter: writer,
    });
    try {
      const headers = { authorization: `Bearer ${await token()}` };
      const plan = await context.app.inject({ method: 'POST', url: '/api/onboarding/operational/plan', headers, payload });
      const response = await context.app.inject({
        method: 'POST', url: '/api/onboarding/operational/complete', headers,
        payload: { ...payload, teamSize: '51+', deploymentPlanId: plan.json().data.id },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('DEPLOYMENT_PLAN_STALE');
      expect(writer.audit).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('persists review before applying the exact plan and marks it applied', async () => {
    const writer = new InMemoryOperationalOnboardingWriter();
    const context = await buildTestApp({}, { membershipFallbackData: onboardingMembershipData, operationalOnboardingWriter: writer });
    try {
      const headers = { authorization: `Bearer ${await token()}` };
      const planned = await context.app.inject({ method: 'POST', url: '/api/onboarding/operational/plan', headers, payload });
      const deploymentPlanId = planned.json().data.id as string;
      const reviewed = await context.app.inject({
        method: 'POST', url: '/api/onboarding/operational/plan/review', headers,
        payload: { ...payload, deploymentPlanId },
      });
      const applied = await context.app.inject({
        method: 'POST', url: '/api/onboarding/operational/complete', headers,
        payload: { ...payload, deploymentPlanId },
      });
      expect(reviewed.statusCode).toBe(200);
      expect(applied.statusCode).toBe(200);
      expect(writer.audit).toHaveLength(1);
    } finally {
      await context.close();
    }
  });

  it('requires authentication', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/onboarding/operational/complete',
        payload,
      });
      expect(response.statusCode).toBe(401);
    } finally {
      await context.close();
    }
  });

  it('completes idempotently for the selected company and audits one write', async () => {
    const writer = new InMemoryOperationalOnboardingWriter();
    const context = await buildTestApp({}, {
      membershipFallbackData: onboardingMembershipData,
      operationalOnboardingWriter: writer,
    });
    try {
      // Nega as duas chaves de módulo pago. O pacote de comércio precisa do PDV,
      // que a matriz comercial remapeou de `modules.premium` para
      // `modules.business` (PDV é vendido a partir do Business, Contratos a
      // partir do Professional — compartilhavam uma chave só). Negar ambas
      // mantém a intenção do teste — recurso indisponível pede upgrade — sem
      // depender de qual das duas o nicho exige.
      const modulosPagos = new Set(['modules.premium', 'modules.business']);
      context.operationalOnboarding.setFeaturePolicy({
        checkFeature: async ({ featureKey }) => ({
          allowed: !modulosPagos.has(featureKey),
          reasonCode: modulosPagos.has(featureKey) ? 'BILLING_FEATURE_DISABLED' : 'BILLING_FEATURE_ENABLED',
        }),
      });
      const headers = { authorization: `Bearer ${await token()}` };
      const first = await context.app.inject({
        method: 'POST',
        url: '/api/onboarding/operational/complete',
        headers,
        payload,
      });
      const repeated = await context.app.inject({
        method: 'POST',
        url: '/api/onboarding/operational/complete',
        headers,
        payload,
      });

      expect(first.statusCode).toBe(200);
      expect(repeated.statusCode).toBe(200);
      expect(repeated.json().data).toEqual(first.json().data);
      expect(first.json().data).toMatchObject({
        completed: true,
        onboardingRequired: false,
        nextRoute: null,
        activationStatus: 'plan_upgrade_required',
        nichePackage: { id: 'commerce', version: 2, familyName: 'Comércio', variationName: 'Comércio' },
      });
      expect(first.json().data.activatedModules).toEqual(expect.arrayContaining(['contacts', 'crm', 'calendar', 'products']));
      expect(first.json().data.activatedModules).not.toContain('pos');
      // O PDV depende do Financeiro (`pos: ['products', 'finance']`), e os dois
      // são vendidos a partir do Business: a dependência bloqueada aparece junto,
      // que é o comportamento correto e não era visível antes.
      expect(first.json().data.unavailableModules).toEqual(expect.arrayContaining([
        expect.objectContaining({ moduleId: 'pos', featureKey: 'modules.business' }),
        expect.objectContaining({ moduleId: 'finance', featureKey: 'modules.business' }),
      ]));
      expect(writer.audit).toEqual([{
        tenantId: 'tenant_1',
        companyId: 'company-1',
        actorId: 'manager-1',
      }]);
    } finally {
      await context.close();
    }
  });

  it('activates premium niche modules only when the company entitlement allows them', async () => {
    const writer = new InMemoryOperationalOnboardingWriter();
    const context = await buildTestApp({}, {
      membershipFallbackData: onboardingMembershipData,
      operationalOnboardingWriter: writer,
    });
    try {
      context.operationalOnboarding.setFeaturePolicy({
        checkFeature: async () => ({ allowed: true, reasonCode: 'BILLING_FEATURE_ENABLED' }),
      });
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/onboarding/operational/complete',
        headers: { authorization: `Bearer ${await token()}` },
        payload,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data).toMatchObject({
        activationStatus: 'channel_pending',
        unavailableModules: [],
      });
      expect(response.json().data.activatedModules).toContain('pos');
    } finally {
      await context.close();
    }
  });

  it('keeps pre-niche clients compatible by defaulting a missing business type to services and commerce', async () => {
    const writer = new InMemoryOperationalOnboardingWriter();
    const context = await buildTestApp({}, {
      membershipFallbackData: onboardingMembershipData,
      operationalOnboardingWriter: writer,
    });
    try {
      const legacyPayload: Record<string, unknown> = { ...payload };
      delete legacyPayload.businessType;
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/onboarding/operational/complete',
        headers: { authorization: `Bearer ${await token()}` },
        payload: legacyPayload,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data.nichePackage).toEqual({
        id: 'services-and-commerce',
        version: 2,
        familyName: 'Serviços e comércio',
        variationName: 'Serviços e comércio',
      });
    } finally {
      await context.close();
    }
  });

  it('rejects a company claimed outside the authenticated membership', async () => {
    const context = await buildTestApp();
    try {
      const signed = await token({
        allowedCompanyIds: [
          { companyId: 'company-1', tenantId: 'tenant_1' },
          { companyId: 'company-2', tenantId: 'tenant_1' },
        ],
      });
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/onboarding/operational/complete',
        headers: { authorization: `Bearer ${signed}` },
        payload,
      });

      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('AUTH_INVALID_TOKEN');
    } finally {
      await context.close();
    }
  });

  it('rejects unknown modules before any write', async () => {
    const writer = new InMemoryOperationalOnboardingWriter();
    const context = await buildTestApp({}, {
      membershipFallbackData: onboardingMembershipData,
      operationalOnboardingWriter: writer,
    });
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/onboarding/operational/complete',
        headers: { authorization: `Bearer ${await token()}` },
        payload: { ...payload, requestedModules: ['CRM', 'Modulo inventado'] },
      });

      expect(response.statusCode).toBe(400);
      expect(writer.audit).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('activates required dependencies for a selected operational module', async () => {
    const writer = new InMemoryOperationalOnboardingWriter();
    const result = await writer.complete({
      tenantId: 'tenant-deps', companyId: 'company-deps', actorId: 'manager-deps', requestId: 'deps',
      companyName: 'Loja', settings: {}, requestedModules: ['PDV'], wantsSofia: false, offeringDescription: 'Varejo', teamSize: '2-5', channels: [], billingMethods: ['PIX'], attendance: 'humano', hours: '09h-18h',
      businessType: 'servicos',
    });
    expect(result.activatedModules).toEqual(expect.arrayContaining(['products', 'inventory', 'pos', 'contacts', 'crm']));
  });

  it('keeps company B state isolated when company A completes onboarding', async () => {
    const writer = new InMemoryOperationalOnboardingWriter();
    const companyB = await writer.complete({
      tenantId: 'tenant-b',
      companyId: 'company-b',
      actorId: 'manager-b',
      requestId: 'seed-b',
      companyName: 'Empresa B',
      businessType: 'servicos',
      settings: {},
      requestedModules: ['CRM'],
      wantsSofia: false,
      offeringDescription: 'Serviços',
      teamSize: 'solo',
      channels: [],
      billingMethods: [],
      attendance: 'humano',
      hours: '09h-18h',
    });
    const context = await buildTestApp({}, {
      membershipFallbackData: onboardingMembershipData,
      operationalOnboardingWriter: writer,
    });
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/onboarding/operational/complete',
        headers: { authorization: `Bearer ${await token()}` },
        payload,
      });

      expect(response.statusCode).toBe(200);
      expect(writer.completed.get('tenant-b:company-b')).toEqual(companyB);
      expect(writer.completed.get('tenant-a:company-b')).toBeUndefined();
      expect(writer.audit).toEqual([
        { tenantId: 'tenant-b', companyId: 'company-b', actorId: 'manager-b' },
        { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'manager-1' },
      ]);
    } finally {
      await context.close();
    }
  });
});
