import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { IntegrationProviderRegistry } from '../api/src/integration-connections/index.js';
import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

// Regressão de escopo (F0-B5 e F0-B5b): nomeia de propósito os provedores que saíram da v1 para
// provar que nenhuma rota, OAuth ou registro os aceita de volta. Fica fora do guarda de escopo
// (scripts/product-scope.config.mjs > IGNORED) porque citar esses nomes é o objetivo do teste.
// Os casos vieram de app.test.ts, integration-oauth-routes.test.ts,
// integration-connection.provider-registry.test.ts e omnichannel.service.test.ts.

describe('provedores removidos da v1 não voltam', () => {
  it('não expõe rotas de integração de provedores removidos', async () => {
    const context = await buildTestApp();
    const removedRoutes = [
      { method: 'PUT' as const, url: '/api/integration-connections/twilio/credentials' },
      { method: 'POST' as const, url: '/api/integration-connections/twilio/messages' },
      { method: 'PUT' as const, url: '/api/integration-connections/elevenlabs/credentials' },
      { method: 'POST' as const, url: '/api/webhooks/integrations/telegram/11111111-1111-4111-8111-111111111111' },
      { method: 'GET' as const, url: '/api/integrations/eduzz/sales' },
    ];
    try {
      for (const route of removedRoutes) {
        const response = await context.app.inject({ ...route, payload: route.method === 'POST' || route.method === 'PUT' ? {} : undefined });
        expect(response.statusCode, `${route.method} ${route.url}`).toBe(404);
        expect(response.json()).toMatchObject({ code: 'ROUTE_NOT_FOUND' });
      }
    } finally {
      await context.close();
    }
  });

  it.each(['microsoft_365', 'eduzz', 'rdstation', 'meta_business'])(
    'não inicia OAuth para o provedor removido %s',
    async (providerId) => {
      const context = await buildTestApp({
        GOOGLE_CLIENT_ID: 'client-id.apps.googleusercontent.com',
        GOOGLE_CLIENT_SECRET: 'server-only-secret',
        GOOGLE_REDIRECT_URI: 'https://app.dz23.com.br/settings/integrations/oauth/callback',
      });
      try {
        const response = await context.app.inject({
          method: 'POST',
          url: `/api/integration-oauth/${providerId}/start`,
          headers: { authorization: `Bearer ${await tenantAdminToken()}` },
        });

        expect(response.statusCode).toBeGreaterThanOrEqual(400);
        expect(response.statusCode).toBeLessThan(500);
        expect(response.body).not.toContain('authorizationUrl');
      } finally {
        await context.close();
      }
    },
  );

  it.each(['telegram', 'twilio', 'elevenlabs', 'openai'])('o registro de integrações não lista %s', (providerId) => {
    expect(new IntegrationProviderRegistry().list().map((item) => item.id)).not.toContain(providerId);
  });

  // F0-B6 (auditoria Qwen da B5b): além de não listar, o registro recusa o id removido em get().
  it.each([
    'telegram', 'twilio', 'elevenlabs', 'openai', 'telnyx', 'traccar', 'woovi', 'mercado_pago', 'asaas',
    'nfe_io', 'google_calendar', 'microsoft_365', 'eduzz', 'rdstation', 'meta_business', 'n8n',
  ])('o registro de integrações recusa get(%s)', (providerId) => {
    expect(() => new IntegrationProviderRegistry().get(providerId as never))
      .toThrowError(expect.objectContaining({ code: 'INTEGRATION_PROVIDER_UNSUPPORTED' }));
  });
});

async function tenantAdminToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'tenant_admin',
    allowedRoles: ['tenant_admin'],
    allowedCompanyIds: [{ tenantId: 'tenant_1', companyId: 'company-1' }],
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject('tenant_admin-1')
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
