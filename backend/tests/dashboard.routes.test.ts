import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { dashboardAccessForMembership } from '../api/src/plugins/public-dashboard.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { MembershipContext, MembershipRole } from '../api/src/membership/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';

describe('dashboard summary route', () => {
  it('is registered, documented and requires authentication', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/dashboard/summary' });
    const specification = context.app.swagger() as { paths?: Record<string, { get?: { tags?: string[] } }> };
    await context.close();

    expect(response.statusCode).toBe(401);
    expect(specification.paths?.['/api/dashboard/summary']?.get?.tags).toEqual(['Dashboard']);
  });

  it('validates timezone and company scope before reading dashboard datasets', async () => {
    const context = await buildTestApp();
    const headers = { authorization: `Bearer ${await token()}` };
    const invalidTimezone = await context.app.inject({ method: 'GET', url: '/api/dashboard/summary?timezone=Invalid%2FZone', headers });
    const deniedCompany = await context.app.inject({ method: 'GET', url: '/api/dashboard/summary?companyId=company-other', headers });
    await context.close();

    expect(invalidTimezone.statusCode).toBe(400);
    expect(invalidTimezone.json()).toMatchObject({ code: 'DASHBOARD_TIMEZONE_INVALID' });
    expect(deniedCompany.statusCode).toBe(403);
  });

  it('documents every dashboard dataset and the strict operational sections', async () => {
    const context = await buildTestApp();
    await context.app.ready();
    const specification = context.app.swagger() as {
      paths?: Record<string, { get?: { responses?: Record<string, { content?: Record<string, { schema?: OpenApiSchema }> }> } }>;
    };
    const schema = specification.paths?.['/api/dashboard/summary']?.get?.responses?.['200']?.content?.['application/json']?.schema;
    const data = schema?.properties?.data;
    const resources = data?.properties?.datasets?.items?.properties?.resource?.enum;
    await context.close();

    expect(resources).toEqual(['customers', 'opportunities', 'sales', 'finance', 'tasks', 'automations', 'whatsapp', 'modules']);
    expect(data?.required).toEqual(expect.arrayContaining([
      'commercialJourney', 'financeOverview', 'serviceOverview', 'operationOverview',
    ]));
    expect(data?.additionalProperties).toBe(false);
    expect(data?.properties?.commercialJourney?.items?.additionalProperties).toBe(false);
    expect(data?.properties?.financeOverview?.additionalProperties).toBe(false);
    expect(data?.properties?.serviceOverview?.additionalProperties).toBe(false);
    expect(data?.properties?.operationOverview?.additionalProperties).toBe(false);
  });

  it('uses actor role as a ceiling while preserving membership specialties', () => {
    expect([...dashboardAccessForMembership(membership('accountant'), 'operator')]).toEqual(['finance', 'tasks', 'automations']);
    expect([...dashboardAccessForMembership(membership('lawyer'), 'operator')]).toEqual(['customers', 'tasks']);
    expect([...dashboardAccessForMembership(membership('operator'), 'operator')]).toEqual([
      'customers', 'opportunities', 'sales', 'tasks', 'automations', 'whatsapp', 'modules',
    ]);
    expect([...dashboardAccessForMembership(membership('manager'), 'manager')]).toEqual([
      'customers', 'opportunities', 'sales', 'finance', 'tasks', 'automations', 'whatsapp', 'modules',
    ]);
    expect([...dashboardAccessForMembership(membership('accountant'), 'viewer')]).toEqual(['tasks']);
    expect([...dashboardAccessForMembership(membership('manager'), 'operator')]).not.toContain('finance');
  });
});

type OpenApiSchema = {
  required?: string[];
  enum?: string[];
  additionalProperties?: boolean;
  properties?: Record<string, OpenApiSchema>;
  items?: OpenApiSchema;
};

function membership(role: MembershipRole): MembershipContext {
  return {
    actorId: `${role}-1`,
    tenantId: 'tenant_1',
    companyId: 'company-1',
    tenantMembership: { actorId: `${role}-1`, tenantId: 'tenant_1', role, status: 'active' },
    companyMembership: { actorId: `${role}-1`, tenantId: 'tenant_1', companyId: 'company-1', role, status: 'active' },
    tenantRole: role,
    companyRole: role,
    status: 'active',
    allowedCompanyIds: ['company-1'],
    roles: [role],
  };
}

async function token(payload: Partial<JwtClaimsPayload> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }], ...payload,
  }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('manager-1')
    .setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode(secret));
}
