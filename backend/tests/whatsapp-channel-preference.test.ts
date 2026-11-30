import { SignJWT } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';

import { createTenantContext } from '../api/src/tenant/index.js';
import { resolvePreferredWhatsAppProvider } from '../api/src/routes/whatsapp/index.js';
import { buildTestApp } from './helpers/app.js';

const secret = new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars');

async function token(actorId: string, companyId: string) {
  return new SignJWT({ tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId, tenantId: 'tenant_1' }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt().setExpirationTime('1h').sign(secret);
}

describe('WhatsApp tenant channel preference', () => {
  afterEach(() => { });

  it('never exposes a persisted Meta preference to a tenant company', async () => {
    const context = await buildTestApp();
    try {
      const scope = { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'user-1' };
      await context.companySettings.update(createTenantContext({
        identity: scope, scope: 'company', source: 'internal_service',
        policy: { requireCompany: true, allowInternalService: true, allowedCompanyIds: [scope.companyId] },
      }), { ...scope, patch: { whatsappOutboundProvider: 'meta_whatsapp' } });

      const response = await context.app.inject({ method: 'GET', url: '/api/whatsapp/channel-preference', headers: { authorization: `Bearer ${await token('user-1', 'company-1')}` } });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data).toMatchObject({ provider: null, options: [{ provider: 'evolution' }] });
      expect(response.json().data.options).toHaveLength(1);
      await expect(resolvePreferredWhatsAppProvider(context.app, scope)).resolves.toBeUndefined();
    } finally { await context.close(); }
  });

  it('rejects selecting Meta from a tenant company context', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method: 'PUT', url: '/api/whatsapp/channel-preference',
        headers: { authorization: `Bearer ${await token('user-1', 'company-1')}` },
        payload: { provider: 'meta_whatsapp' },
      });
      expect(response.statusCode).toBe(400);
    } finally { await context.close(); }
  });

  it('keeps Evolution as the only selectable company provider', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({ method: 'GET', url: '/api/whatsapp/channel-preference', headers: { authorization: `Bearer ${await token('user-1', 'company-1')}` } });
      expect(response.statusCode).toBe(200);
      expect(response.json().data.options).toEqual([{ provider: 'evolution', connected: false, label: 'Evolution API', reasonCode: 'EVOLUTION_NOT_CONNECTED' }]);
    } finally { await context.close(); }
  });
});
