import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { buildTestApp } from './helpers/app.js';

async function token(actorId = 'manager-1', role: 'manager' | 'viewer' = 'manager') {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({ tenantId: 'tenant_1', role, allowedRoles: [role], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(actorId)
    .setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

describe('business units core routes', () => {
  it('creates idempotently and reads only inside the authenticated company', async () => {
    const context = await buildTestApp();
    try {
      const headers = { authorization: `Bearer ${await token()}` };
      const input = { companyId: 'company-1', code: 'matriz-sp', name: 'Matriz São Paulo' };
      const first = await context.app.inject({ method: 'POST', url: '/api/business-units', headers, payload: input });
      const replay = await context.app.inject({ method: 'POST', url: '/api/business-units', headers, payload: input });
      expect(first.statusCode).toBe(201);
      expect(replay.statusCode).toBe(201);
      expect(replay.json().data.id).toBe(first.json().data.id);
      expect(first.json().data).toMatchObject({ companyId: 'company-1', code: 'MATRIZ-SP', name: 'Matriz São Paulo', status: 'ACTIVE' });

      const listed = await context.app.inject({ method: 'GET', url: '/api/business-units?companyId=company-1', headers });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().data).toHaveLength(1);
      const unit = await context.app.inject({ method: 'GET', url: `/api/business-units/${first.json().data.id}?companyId=company-1`, headers });
      expect(unit.statusCode).toBe(200);

      const crossCompany = await context.app.inject({ method: 'GET', url: '/api/business-units?companyId=company-2', headers });
      expect(crossCompany.statusCode).toBe(403);
      expect(crossCompany.json().error.code).toBe('WORKSPACE_RECORD_COMPANY_DENIED');
    } finally { await context.close(); }
  });

  it('denies missing authentication and viewer writes at the namespace policy boundary', async () => {
    const context = await buildTestApp();
    try {
      const anonymous = await context.app.inject({ method: 'GET', url: '/api/business-units?companyId=company-1' });
      expect(anonymous.statusCode).toBe(401);
      const viewer = await context.app.inject({
        method: 'POST', url: '/api/business-units', headers: { authorization: `Bearer ${await token('viewer-1', 'viewer')}` },
        payload: { companyId: 'company-1', code: 'FILIAL', name: 'Filial' },
      });
      expect(viewer.statusCode).toBe(403);
      // F1-FIX14: criar unidade decide pelo perfil (settings.edit) antes do RBAC.
      expect(viewer.json().error.code).toBe('ACCESS_ACTION_DENIED');
    } finally { await context.close(); }
  });

  it('registers an explicit policy for every route in the new namespace', async () => {
    const context = await buildTestApp();
    try {
      const policies = context.app.routePolicyRegistry.list().filter((item) => item.path.startsWith('/api/business-units'));
      expect(policies.map(({ method, path, mode }) => `${method} ${path} ${mode}`).sort()).toEqual([
        'GET /api/business-units permission',
        'GET /api/business-units/:unitId permission',
        'POST /api/business-units permission',
      ]);
    } finally { await context.close(); }
  });
});
