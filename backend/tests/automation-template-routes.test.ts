import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

async function managerToken() {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

describe('automation template routes', () => {
  it('exposes production package metadata to an authenticated company member', async () => {
    const context = await buildTestApp();
    try {
      const capabilityScopes: Array<{ tenantId: string; companyId: string }> = [];
      context.app.automationCapabilities = async (scope) => {
        capabilityScopes.push({ tenantId: scope.tenantId, companyId: scope.companyId });
        return ['crm', 'finance'];
      };
      const response = await context.app.inject({ method: 'GET', url: '/api/automation/templates?companyId=company-1', headers: { authorization: `Bearer ${await managerToken()}` } });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      const template = body.data.find((item: { key: string }) => item.key === 'sales-lead-follow-up');
      expect(body.success).toBe(true);
      expect(template).toMatchObject({ key: 'sales-lead-follow-up', requiredCapabilities: ['crm', 'scheduler'], riskLevel: 'medium' });
      expect(template.permissions).toContain('tasks:write');
      expect(template.cost).toMatchObject({ monthlyFixed: 0, costUnitsPerRun: 2 });
      expect(template.availability).toMatchObject({
        ready: false,
        missingCapabilities: ['scheduler'],
      });
      expect(template.availability.availableCapabilities).toEqual(expect.arrayContaining(['crm', 'finance']));
      expect(capabilityScopes).toEqual([{ tenantId: 'tenant_1', companyId: 'company-1' }]);
      expect(body.data.every((item: { executor: { kind: string } }) => item.executor.kind === 'native_backend')).toBe(true);
    } finally { await context.close(); }
  });

  it('protects package installation from anonymous requests', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({ method: 'POST', url: '/api/automation/templates/sales-lead-follow-up/install?companyId=company-1', payload: {} });
      expect(response.statusCode).toBe(401);
    } finally { await context.close(); }
  });

  it('protects package removal from anonymous requests', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({ method: 'DELETE', url: '/api/automation/rules/00000000-0000-4000-8000-000000000001?companyId=company-1' });
      expect(response.statusCode).toBe(401);
    } finally { await context.close(); }
  });
});
