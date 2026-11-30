import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

describe('integration OAuth routes', () => {
  it('completes the authenticated connection list pre-validation hook', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method: 'GET',
        url: '/api/integration-oauth',
        headers: { authorization: `Bearer ${await managerToken()}` },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ success: true, data: [] });
    } finally {
      await context.close();
    }
  });

  it('starts the Google Workspace OAuth flow with PKCE and only login and calendar scopes', async () => {
    const context = await buildTestApp({
      GOOGLE_CLIENT_ID: 'client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'server-only-secret',
      GOOGLE_REDIRECT_URI: 'https://app.dz23.com.br/settings/integrations/oauth/callback',
    });
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/integration-oauth/google_workspace/start',
        headers: { authorization: `Bearer ${await tenantAdminToken()}` },
      });

      expect(response.statusCode).toBe(200);
      const authorizationUrl = new URL(response.json().data.authorizationUrl as string);
      expect(authorizationUrl.origin + authorizationUrl.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
      expect(authorizationUrl.searchParams.get('redirect_uri'))
        .toBe('https://app.dz23.com.br/settings/integrations/oauth/callback');
      expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authorizationUrl.searchParams.get('scope')?.split(' ')).toEqual([
        'openid',
        'email',
        'https://www.googleapis.com/auth/calendar',
      ]);
      expect(response.body).not.toContain('server-only-secret');
    } finally {
      await context.close();
    }
  });

  it.each(['gmail', 'google_drive', 'google_calendar'])(
    'no longer starts OAuth for the retired provider %s',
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

        // Recusa estável: 400 de validação apontando o providerId (só google_workspace é aceito).
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          code: 'VALIDATION_ERROR',
          error: { code: 'VALIDATION_ERROR', details: { issues: [expect.objectContaining({ path: ['providerId'] })] } },
        });
        expect(response.body).not.toContain('authorizationUrl');
      } finally {
        await context.close();
      }
    },
  );
});

async function managerToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ tenantId: 'tenant_1', companyId: 'company-1' }],
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject('manager-1')
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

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
