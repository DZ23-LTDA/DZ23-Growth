import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);

const routeBase = {
  displayName: 'DZ23 Test Channel',
  tenantId: 'tenant_1',
  companyId: 'company-1',
  project: 'dz23',
  qdrantCollection: 'dz23_tenant_1_sofia',
  autoReplyEnabled: true,
  status: 'active' as const,
  createdAt: '2026-07-05T00:00:00.000Z',
  updatedAt: '2026-07-05T00:00:00.000Z',
};

const metaRoute = {
  ...routeBase,
  id: 'route-meta-status',
  provider: 'meta_whatsapp' as const,
  channelKey: '1234567890',
};

const evolutionRoute = {
  ...routeBase,
  id: 'route-evolution-status',
  provider: 'evolution' as const,
  channelKey: 'dz23-default',
};

const tenantOnlyEvolutionRoute = {
  ...evolutionRoute,
  id: 'route-evolution-tenant-only',
  companyId: undefined,
};

async function token(payload: Partial<JwtClaimsPayload> = {}): Promise<string> {
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    ...payload,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(payload.sub ?? 'user-1')
    .setIssuedAt(payload.iat ?? now)
    .setExpirationTime(payload.exp ?? now + 3600)
    .sign(new TextEncoder().encode(secret));
}

describe('WhatsApp runtime status API', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('requires authentication', async () => {
    const context = await buildTestApp();

    const response = await context.app.inject('/api/whatsapp/status');

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ success: false, code: 'AUTH_REQUIRED' });
    await context.close();
  });

  it('returns sanitized Meta, Evolution and Sofia runtime status', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: 'CONNECTED',
        code_verification_status: 'EXPIRED',
        quality_rating: 'UNKNOWN',
        platform_type: 'CLOUD_API',
        messaging_limit_tier: 'TIER_250',
      }), { status: 200 }));

    const context = await buildTestApp({
      API_PUBLIC_URL: 'https://api.dz23.com.br',
      WHATSAPP_ACCESS_TOKEN: 'EAATestConfiguredNotARealSecretValue',
      WHATSAPP_PHONE_NUMBER_ID: '1234567890',
      WHATSAPP_BUSINESS_ACCOUNT_ID: '987654321',
      WHATSAPP_VERIFY_TOKEN: 'verify-token-value',
      WHATSAPP_APP_SECRET: 'app-secret-value',
      WHATSAPP_API_VERSION: 'v23.0',
      EVOLUTION_URL: 'https://evolution.dz23.com.br',
      EVOLUTION_API_KEY: 'evolution-secret-value',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-default',
      EVOLUTION_WEBHOOK_SECRET: 'evolution-webhook-secret',
    }, {
      sofiaOrchestratorFallbackData: { routes: [metaRoute, evolutionRoute] },
    });
    const signed = await token();

    const response = await context.app.inject({
      method: 'GET',
      url: '/api/whatsapp/status',
      headers: { authorization: `Bearer ${signed}` },
    });
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        management: {
          canManageInstance: false,
          reasonCode: 'ROLE_REQUIRED',
        },
        meta: {
          status: 'configured',
          configured: true,
          webhookUrl: 'https://api.dz23.com.br/api/webhooks/meta/whatsapp',
          callbackUrl: 'https://api.dz23.com.br/api/webhooks/meta/whatsapp',
          apiVersion: 'v23.0',
          outboundConfigured: true,
          signatureValidationConfigured: true,
          phone: {
            checked: true,
            status: 'CONNECTED',
            codeVerificationStatus: 'EXPIRED',
            qualityRating: 'UNKNOWN',
            platformType: 'CLOUD_API',
            messagingLimitTier: 'TIER_250',
          },
          required: {
            accessToken: true,
            phoneNumberId: true,
            businessAccountId: true,
            verifyToken: true,
          },
        },
        evolution: {
          status: 'configured',
          configured: true,
          webhookUrl: 'https://api.dz23.com.br/api/webhooks/evolution/whatsapp',
          instanceDefaultConfigured: false,
          connection: {
            state: 'close',
            connected: false,
            checked: false,
          },
        },
        sofia: {
          nativePipelineEnabled: true,
          inboundCanReply: true,
          routes: {
            meta: {
              checked: true,
              active: true,
              companyScoped: true,
              project: 'dz23',
              displayName: 'DZ23 Test Channel',
            },
            evolution: {
              checked: false,
              active: false,
              companyScoped: false,
            },
          },
        },
      },
    });
    expect(serialized).not.toContain('EAATestConfigured');
    expect(serialized).not.toContain('verify-token-value');
    expect(serialized).not.toContain('app-secret-value');
    expect(serialized).not.toContain('evolution-secret-value');
    expect(serialized).not.toContain(signed);
    expect(globalThis.fetch).toHaveBeenNthCalledWith(
      1,
      'https://graph.facebook.com/v23.0/1234567890?fields=status%2Ccode_verification_status%2Cquality_rating%2Cplatform_type%2Cmessaging_limit_tier',
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: 'Bearer EAATestConfiguredNotARealSecretValue',
        }),
      }),
    );
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await context.close();
  });

  it('does not expose a tenant-scoped Meta vault in runtime status', async () => {
    const phoneNumberId = 'phone-company-a';
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/phone_numbers')) return Response.json({ data: [{ id: phoneNumberId }] });
      if (url.includes(`/${phoneNumberId}?fields=id,verified_name`)) return Response.json({ id: phoneNumberId, verified_name: 'Company A', display_phone_number: '+55 11 98765-4321' });
      if (url.includes(`/${phoneNumberId}?fields=`)) return Response.json({ status: 'CONNECTED', code_verification_status: 'VERIFIED', quality_rating: 'GREEN' });
      return new Response('{}', { status: 404 });
    }));
    const scopedRoute = { ...metaRoute, id: 'route-meta-managed', channelKey: phoneNumberId };
    const context = await buildTestApp({ API_PUBLIC_URL: 'https://api.dz23.com.br' }, {
      sofiaOrchestratorFallbackData: { routes: [scopedRoute] },
    });
    const credentials = {
      accessToken: 'meta-company-a-access-token', phoneNumberId, wabaId: 'waba-company-a',
      verifyToken: 'meta-company-a-verify-token', appSecret: 'meta-company-a-app-secret',
    };
    try {
      await context.app.integrationConnections.saveCredentialSet({ tenantId: 'tenant_1', companyId: 'company-1', actorId: 'tenant_owner-1' }, 'meta_whatsapp', { credentials });
      const response = await context.app.inject({ method: 'GET', url: '/api/whatsapp/status', headers: { authorization: `Bearer ${await token()}` } });
      const serialized = response.body;
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data.meta).toMatchObject({
        configured: false, outboundConfigured: false, signatureValidationConfigured: false,
        phone: { checked: false },
      });
      expect(response.json().data.sofia.routes.meta).toMatchObject({ companyScoped: false });
      for (const secret of Object.values(credentials)) expect(serialized).not.toContain(secret);
    } finally {
      await context.close();
    }
  });

  it('R-F7-01: activates Sofia on the company own Meta connection', async () => {
    const phoneNumberId = 'phone-company-activation';
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/phone_numbers')) return Response.json({ data: [{ id: phoneNumberId }] });
      if (url.includes(`/${phoneNumberId}?fields=id,verified_name`)) {
        return Response.json({ id: phoneNumberId, verified_name: 'Company Activation', display_phone_number: '+55 11 98765-4321' });
      }
      return new Response('{}', { status: 404 });
    }));
    const context = await buildTestApp({ API_PUBLIC_URL: 'https://api.dz23.com.br' });
    try {
      await context.app.integrationConnections.saveCredentialSet(
        { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'tenant_owner-1' },
        'meta_whatsapp',
        { credentials: {
          accessToken: 'meta-activation-access-token',
          phoneNumberId,
          wabaId: 'waba-company-activation',
          verifyToken: 'meta-activation-verify-token',
          appSecret: 'meta-activation-app-secret',
        } },
      );
      const authorization = `Bearer ${await token({ sub: 'platform_owner-1', role: 'platform_owner', allowedRoles: ['platform_owner'], isPlatformActor: true })}`;
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/whatsapp/meta/activate',
        headers: { authorization },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ data: { phoneNumberId, active: true } });
      await expect(context.sofiaOrchestrator.resolveRouteForScope(
        'meta_whatsapp', phoneNumberId, 'tenant_1', 'company-1',
      )).resolves.toMatchObject({ tenantId: 'tenant_1', companyId: 'company-1', status: 'active' });
      expect(response.body).not.toContain('meta-activation-access-token');
      expect(response.body).not.toContain('meta-activation-app-secret');
    } finally {
      await context.close();
    }
  });

  it('R-F7-01: refuses Meta Sofia activation while the company has no Meta connection', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/whatsapp/meta/activate',
        headers: { authorization: `Bearer ${await token({ sub: 'platform_owner-1', role: 'platform_owner', allowedRoles: ['platform_owner'], isPlatformActor: true })}` },
      });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: 'WHATSAPP_CONNECTION_REQUIRED' } });
    } finally {
      await context.close();
    }
  });

  it('R-F7-01: deletes the company own Meta connection and archives its Sofia route', async () => {
    const phoneNumberId = 'phone-company-delete';
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/phone_numbers')) return Response.json({ data: [{ id: phoneNumberId }] });
      if (url.includes(`/${phoneNumberId}?fields=id,verified_name`)) return Response.json({ id: phoneNumberId, verified_name: 'Company Delete', display_phone_number: '+55 11 98765-4321' });
      return new Response('{}', { status: 404 });
    }));
    const context = await buildTestApp({ API_PUBLIC_URL: 'https://api.dz23.com.br' });
    const scope = { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'tenant_owner-1' };
    try {
      await context.app.integrationConnections.saveCredentialSet(scope, 'meta_whatsapp', { credentials: {
        accessToken: 'meta-delete-access-token', phoneNumberId, wabaId: 'waba-company-delete',
        verifyToken: 'meta-delete-verify-token', appSecret: 'meta-delete-app-secret',
      } });
      await context.sofiaOrchestrator.saveManagedRoute({
        provider: 'meta_whatsapp', channelKey: phoneNumberId, displayName: 'Company Delete',
        tenantId: scope.tenantId, companyId: scope.companyId, project: 'dz23',
        qdrantCollection: 'dz23_tenant_1_company_1', status: 'active',
      });
      const authorization = `Bearer ${await token({ sub: 'platform_owner-1', role: 'platform_owner', allowedRoles: ['platform_owner'], isPlatformActor: true })}`;
      const response = await context.app.inject({ method: 'DELETE', url: '/api/whatsapp/meta/connection', headers: { authorization } });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ data: { providerId: 'meta_whatsapp', deleted: true } });
      await expect(context.app.integrationConnections.resolveRuntimeCredentialSet(scope, 'meta_whatsapp')).resolves.toBeUndefined();
      await expect(context.sofiaOrchestrator.resolveRouteForScope('meta_whatsapp', phoneNumberId, scope.tenantId, scope.companyId)).resolves.toBeUndefined();
      expect(response.body).not.toContain('meta-delete-access-token');
    } finally {
      await context.close();
    }
  });

  it('keeps status successful when Evolution state cannot be checked', async () => {
    const context = await buildTestApp({
      EVOLUTION_URL: 'https://evolution.dz23.com.br',
      EVOLUTION_API_KEY: 'evolution-secret-value',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-default',
    });
    const signed = await token();

    const response = await context.app.inject({
      method: 'GET',
      url: '/api/whatsapp/status',
      headers: { authorization: `Bearer ${signed}` },
    });
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      data: {
        evolution: {
          connection: {
            state: 'close',
            connected: false,
            checked: false,
          },
        },
      },
    });
    expect(serialized).not.toContain('evolution-secret-value');
    expect(serialized).not.toContain('network token-shaped failure');
    await context.close();
  });

  it('reports native replies available when only Evolution outbound is configured', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      instance: { state: 'open' },
    }), { status: 200 }));

    const context = await buildTestApp({
      WHATSAPP_ACCESS_TOKEN: '',
      WHATSAPP_PHONE_NUMBER_ID: '',
      WHATSAPP_BUSINESS_ACCOUNT_ID: '',
      WHATSAPP_VERIFY_TOKEN: '',
      EVOLUTION_URL: 'https://evolution.dz23.com.br',
      EVOLUTION_API_KEY: 'evolution-secret-value',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-default',
    }, {
      sofiaOrchestratorFallbackData: { routes: [evolutionRoute] },
    });
    const signed = await token();

    const response = await context.app.inject({
      method: 'GET',
      url: '/api/whatsapp/status',
      headers: { authorization: `Bearer ${signed}` },
    });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      data: {
        meta: {
          configured: false,
          outboundConfigured: false,
        },
        evolution: {
          configured: true,
          instanceDefaultConfigured: false,
          connection: {
            state: 'close',
            connected: false,
            checked: false,
          },
        },
        sofia: {
          nativePipelineEnabled: true,
          inboundCanReply: false,
          routes: {
            evolution: {
              checked: false,
              active: false,
              companyScoped: false,
            },
          },
        },
      },
    });
    expect(JSON.stringify(body)).not.toContain('evolution-secret-value');
    await context.close();
  });

  it('does not report native panel-ready replies when the configured route is not company-scoped', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      instance: { state: 'open' },
    }), { status: 200 }));

    const context = await buildTestApp({
      WHATSAPP_ACCESS_TOKEN: '',
      WHATSAPP_PHONE_NUMBER_ID: '',
      WHATSAPP_BUSINESS_ACCOUNT_ID: '',
      WHATSAPP_VERIFY_TOKEN: '',
      EVOLUTION_URL: 'https://evolution.dz23.com.br',
      EVOLUTION_API_KEY: 'evolution-secret-value',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-default',
    }, {
      sofiaOrchestratorFallbackData: { routes: [tenantOnlyEvolutionRoute] },
    });
    const signed = await token();

    const response = await context.app.inject({
      method: 'GET',
      url: '/api/whatsapp/status',
      headers: { authorization: `Bearer ${signed}` },
    });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      data: {
        evolution: {
          connection: {
            state: 'close',
            connected: false,
            checked: false,
          },
        },
        sofia: {
          inboundCanReply: false,
          routes: {
            evolution: {
              checked: false,
              active: false,
              companyScoped: false,
            },
          },
        },
      },
    });
    expect(JSON.stringify(body)).not.toContain('evolution-secret-value');
    await context.close();
  });

  it('reports placeholders and missing values as not configured', async () => {
    const context = await buildTestApp({
      WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-token',
      WHATSAPP_PHONE_NUMBER_ID: '',
      WHATSAPP_BUSINESS_ACCOUNT_ID: '',
      WHATSAPP_VERIFY_TOKEN: '',
      EVOLUTION_API_KEY: '',
      EVOLUTION_INSTANCE_DEFAULT: '',
    });
    const signed = await token();

    const response = await context.app.inject({
      method: 'GET',
      url: '/api/whatsapp/status',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      data: {
        meta: {
          status: 'not_configured',
          configured: false,
          required: {
            accessToken: false,
            phoneNumberId: false,
            businessAccountId: false,
            verifyToken: false,
          },
        },
        evolution: {
          status: 'partial',
          configured: false,
          required: {
            apiUrl: true,
            apiKey: false,
          },
        },
        sofia: {
          inboundCanReply: false,
        },
      },
    });
    await context.close();
  });
});
