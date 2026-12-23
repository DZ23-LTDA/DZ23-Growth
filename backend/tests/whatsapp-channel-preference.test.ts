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

  it('R-F7-01: a persisted Meta preference is shown to its own company, as not connected while there is no connection', async () => {
    const context = await buildTestApp();
    try {
      const scope = { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'user-1' };
      await context.companySettings.update(createTenantContext({
        identity: scope, scope: 'company', source: 'internal_service',
        policy: { requireCompany: true, allowInternalService: true, allowedCompanyIds: [scope.companyId] },
      }), { ...scope, patch: { whatsappOutboundProvider: 'meta_whatsapp' } });

      const response = await context.app.inject({ method: 'GET', url: '/api/whatsapp/channel-preference', headers: { authorization: `Bearer ${await token('user-1', 'company-1')}` } });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data).toMatchObject({ provider: 'meta_whatsapp', options: [{ provider: 'meta_whatsapp', connected: false }, { provider: 'evolution' }] });
      expect(response.json().data.options).toHaveLength(2);
      await expect(resolvePreferredWhatsAppProvider(context.app, scope)).resolves.toBe('meta_whatsapp');
    } finally { await context.close(); }
  });

  it('R-F7-01: rejects selecting Meta while the company has not connected it', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method: 'PUT', url: '/api/whatsapp/channel-preference',
        headers: { authorization: `Bearer ${await token('user-1', 'company-1')}` },
        payload: { provider: 'meta_whatsapp' },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'WHATSAPP_CHANNEL_NOT_CONNECTED' });
    } finally { await context.close(); }
  });

  it('R-F7-01: offers the official channel and Evolution, both disconnected in a new company', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({ method: 'GET', url: '/api/whatsapp/channel-preference', headers: { authorization: `Bearer ${await token('user-1', 'company-1')}` } });
      expect(response.statusCode).toBe(200);
      expect(response.json().data.options).toEqual([{ provider: 'meta_whatsapp', connected: false, label: 'WhatsApp oficial (Meta)', reasonCode: 'META_WHATSAPP_NOT_CONNECTED' }, { provider: 'evolution', connected: false, label: 'Evolution API', reasonCode: 'EVOLUTION_NOT_CONNECTED' }]);
    } finally { await context.close(); }
  });
});
