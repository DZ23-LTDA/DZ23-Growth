import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp as buildTestAppBase } from './helpers/app.js';
import { evolutionJaExistia } from './helpers/cliente-escreveu.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { opaqueInstanceName } from '../api/src/whatsapp/evolution-tenant-instance.service.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

// D6b: convite, upload e conexão de WhatsApp gastam cota do plano (D18) — sem
// assinatura válida a API recusa com 402. Estes contratos rodam com plano Business.
// F7-B1 (R-F7-38): são os contratos da instância que a empresa já tinha; a conexão nova está em whatsapp-evolution-policy.test.ts.
const buildTestApp: typeof buildTestAppBase = async (overrides = {}, options = {}) => {
  const context = await buildTestAppBase(overrides, { billing: cobrancaComPlano('business', 'tenant_1', 'company-1'), ...options });
  evolutionJaExistia(context.app);
  return context;
};

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);
const evolutionGlobalKey = 'evolution-global-key';
const expectedInstanceName = opaqueInstanceName(
  { tenantId: 'tenant_1', companyId: 'company-1' },
  evolutionGlobalKey,
);

async function platformOwnerToken(payload: Partial<JwtClaimsPayload> = {}): Promise<string> {
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'platform_owner',
    allowedRoles: ['platform_owner'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    isPlatformActor: true,
    ...payload,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(payload.sub ?? 'platform_owner-1')
    .setIssuedAt(payload.iat ?? now)
    .setExpirationTime(payload.exp ?? now + 3600)
    .sign(new TextEncoder().encode(secret));
}

async function managerToken(payload: Partial<JwtClaimsPayload> = {}): Promise<string> {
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

async function crossCompanyManagerToken(): Promise<string> {
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-2', tenantId: 'tenant_1' }],
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject('cross-company-user')
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode(secret));
}

describe('Evolution instance connection API', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requires authentication to connect', async () => {
    const context = await buildTestApp();

    const response = await context.app.inject({ method: 'POST', url: '/api/whatsapp/evolution/connect' });

    expect(response.statusCode).toBe(401);
    await context.close();
  });

  it('requires platform:admin to connect (manager is forbidden)', async () => {
    const context = await buildTestApp({
      EVOLUTION_API_KEY: 'evolution-global-key',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-primary',
    });
    const signed = await managerToken();

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/whatsapp/evolution/connect',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode, JSON.stringify(response.json())).toBe(403);
    await context.close();
  });

  it('does not inherit an administrator role from another company', async () => {
    const context = await buildTestApp({
      EVOLUTION_API_KEY: 'evolution-global-key',
    }, {
      membershipFallbackData: {
        tenantMemberships: [
          { actorId: 'cross-company-user', tenantId: 'tenant_1', role: 'manager', status: 'active' },
        ],
        companyMemberships: [
          { actorId: 'cross-company-user', tenantId: 'tenant_1', companyId: 'company-1', role: 'company_admin', status: 'active' },
          { actorId: 'cross-company-user', tenantId: 'tenant_1', companyId: 'company-2', role: 'viewer', status: 'active' },
        ],
      },
      companiesFallbackData: {
        companies: [
          {
            id: 'company-1',
            tenantId: 'tenant_1',
            slug: 'company-one',
            name: 'Company One',
            status: 'active',
            type: 'services',
            createdAt: '2026-07-02T00:00:00.000Z',
            updatedAt: '2026-07-02T00:00:00.000Z',
          },
          {
            id: 'company-2',
            tenantId: 'tenant_1',
            slug: 'company-two',
            name: 'Company Two',
            status: 'active',
            type: 'services',
            createdAt: '2026-07-02T00:00:00.000Z',
            updatedAt: '2026-07-02T00:00:00.000Z',
          },
        ],
      },
      usersFallbackData: {
        users: [{
          id: 'cross-company-user',
          email: 'cross-company-user@dz23.com.br',
          status: 'active',
          profile: { displayName: 'Cross Company User' },
          createdAt: '2026-07-02T00:00:00.000Z',
          updatedAt: '2026-07-02T00:00:00.000Z',
        }],
      },
    });
    const signed = await crossCompanyManagerToken();

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/whatsapp/evolution/connect',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode, JSON.stringify(response.json())).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'EVOLUTION_INSTANCE_MANAGEMENT_FORBIDDEN' },
    });
    await context.close();
  });

  it('creates the instance and returns a QR code for a platform owner', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        instance: { instanceName: 'dz23-primary', status: 'created' },
        hash: 'irrelevant-per-instance-hash',
        qrcode: { base64: 'iVBORw0KGgoAAAANSUhEUg==' },
      }), { status: 201, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        url: 'https://api.dz23.com.br/api/webhooks/evolution/whatsapp',
        enabled: true,
      }), { status: 201, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const context = await buildTestApp({
      EVOLUTION_URL: 'http://evolution-test:8080',
      EVOLUTION_API_KEY: 'evolution-global-key',
      EVOLUTION_WEBHOOK_SECRET: 'placeholder-evolution-webhook-secret-at-least-32-chars',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-primary',
      API_PUBLIC_URL: 'https://api.dz23.com.br',
    });
    const signed = await platformOwnerToken();

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/whatsapp/evolution/connect',
      headers: { authorization: `Bearer ${signed}` },
    });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        instanceName: expectedInstanceName,
        qrCode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
      },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://evolution-test:8080/instance/create',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ apikey: 'evolution-global-key' }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      `http://evolution-test:8080/webhook/set/${expectedInstanceName}`,
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"webhook"'),
      }),
    );
    await context.close();
  });

  it('refuses to claim an existing remote instance without a local ownership record', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Instance already in use' }), { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ base64: 'freshQrBase64==' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    vi.stubGlobal('fetch', fetchMock);

    const context = await buildTestApp({
      EVOLUTION_URL: 'http://evolution-test:8080',
      EVOLUTION_API_KEY: 'evolution-global-key',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-primary',
      API_PUBLIC_URL: 'https://api.dz23.com.br',
    });
    const signed = await platformOwnerToken();

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/whatsapp/evolution/connect',
      headers: { authorization: `Bearer ${signed}` },
    });
    const body = response.json();

    expect(response.statusCode).toBe(409);
    expect(body).toMatchObject({
      success: false,
      error: { code: 'EVOLUTION_INSTANCE_OWNERSHIP_CONFLICT' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(2, `http://evolution-test:8080/instance/connect/${expectedInstanceName}`, expect.anything());
    await context.close();
  });

  it('does not delete a stale instance when ownership cannot be proven', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Instance already in use' }), { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        instance: { instanceName: 'dz23-primary', state: 'close' },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        instance: { instanceName: 'dz23-primary', state: 'close' },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        instance: { instanceName: 'dz23-primary', status: 'created' },
        qrcode: { base64: 'recreatedQrBase64==' },
      }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ enabled: true }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }));
    vi.stubGlobal('fetch', fetchMock);

    const context = await buildTestApp({
      EVOLUTION_URL: 'http://evolution-test:8080',
      EVOLUTION_API_KEY: 'evolution-global-key',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-primary',
      API_PUBLIC_URL: 'https://api.dz23.com.br',
    });
    const signed = await platformOwnerToken();

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/whatsapp/evolution/connect',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      success: false,
      error: { code: 'EVOLUTION_INSTANCE_OWNERSHIP_CONFLICT' },
    });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/instance/delete/'))).toBe(false);
    await context.close();
  });

  it('does not depend on the legacy EVOLUTION_INSTANCE_DEFAULT', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        instance: { status: 'created' },
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ enabled: true }), { status: 201 })));
    const context = await buildTestApp({
      EVOLUTION_API_KEY: 'evolution-global-key',
      EVOLUTION_INSTANCE_DEFAULT: '',
    });
    const signed = await platformOwnerToken();

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/whatsapp/evolution/connect',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(200);
    await context.close();
  });

  it('returns a clear error when the secure instance namespace is not configured', async () => {
    const context = await buildTestApp({
      EVOLUTION_API_KEY: '',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-primary',
    });
    const signed = await platformOwnerToken();

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/whatsapp/evolution/connect',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      success: false,
      error: { code: 'EVOLUTION_INSTANCE_NAMESPACE_SECRET_REQUIRED' },
    });
    await context.close();
  });

  it('reports connection state without requiring platform:admin', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      instance: { instanceName: 'dz23-primary', state: 'open' },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const context = await buildTestApp({
      EVOLUTION_URL: 'http://evolution-test:8080',
      EVOLUTION_API_KEY: 'evolution-global-key',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-primary',
    });
    const signed = await platformOwnerToken();

    const response = await context.app.inject({
      method: 'GET',
      url: '/api/whatsapp/evolution/connection-state',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: { instanceName: expectedInstanceName, state: 'close', connected: false },
    });
    await context.close();
  });

  it('disconnects (logout) as a platform owner', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    const context = await buildTestApp({
      EVOLUTION_URL: 'http://evolution-test:8080',
      EVOLUTION_API_KEY: 'evolution-global-key',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-primary',
    });
    const signed = await platformOwnerToken();

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/whatsapp/evolution/disconnect',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ success: true, data: { disconnected: true } });
    expect(fetchMock).not.toHaveBeenCalled();
    await context.close();
  });
});
