import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type { ActorRole, JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);
const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';

async function token(role: ActorRole): Promise<string> {
  const payload: Partial<JwtClaimsPayload> = {
    tenantId: 'tenant_1',
    role,
    allowedRoles: [role],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
  };

  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(`${role}-1`)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode(secret));
}

const uploadPayload = {
  tenantId: 'tenant_1',
  companyId: 'company-1',
  module: 'contracts',
  filename: 'contract.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 3,
  objectBodyRef: 'object-body-ref',
};

describe('Internal routes registration', () => {
  it('does not register internal routes in production even when flag is true', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'production',
      INTERNAL_ROUTES_ENABLED: 'true',
      INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS: 'production,test,development',
      INTERNAL_ROUTES_ALLOWED_IPS: '127.0.0.1',
    });

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      payload: uploadPayload,
    });

    expect(response.statusCode).toBe(404);
    await context.close();
  });

  it('registers only Sofia internal routes in production with explicit network allowlist', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'production',
      INTERNAL_ROUTES_ENABLED: 'true',
      INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS: 'production,test,development',
      INTERNAL_ROUTES_ALLOWED_IPS: '127.0.0.1',
    });

    const storage = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      payload: uploadPayload,
    });
    const sofia = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/route',
      payload: { provider: 'meta_whatsapp', channelKey: 'phone-1' },
    });

    expect(storage.statusCode).toBe(404);
    expect(sofia.statusCode).toBe(401);
    expect(sofia.json()).toMatchObject({
      success: false,
      code: 'INTERNAL_SERVICE_AUTH_REQUIRED',
    });
    await context.close();
  });

  it('does not register internal routes in production when flag is false', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'production',
      INTERNAL_ROUTES_ENABLED: 'false',
    });

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      payload: uploadPayload,
    });

    expect(response.statusCode).toBe(404);
    await context.close();
  });

  it('does not register internal routes in test when flag is false', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'false',
    });

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      payload: uploadPayload,
    });

    expect(response.statusCode).toBe(404);
    await context.close();
  });

  it('registers internal routes in test when flag is true', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      payload: uploadPayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'INTERNAL_SERVICE_AUTH_REQUIRED',
    });
    await context.close();
  });

  it('registers internal routes in development when flag is true', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'development',
      INTERNAL_ROUTES_ENABLED: 'true',
    });

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      payload: uploadPayload,
    });

    expect(response.statusCode).toBe(401);
    await context.close();
  });

  it('rejects JWT alone before RBAC because service token is required', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const signed = await token('viewer');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      headers: { authorization: `Bearer ${signed}` },
      payload: uploadPayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'INTERNAL_SERVICE_AUTH_REQUIRED',
    });
    await context.close();
  });

  it('rejects valid internal service token without user JWT when route requires actor', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload: uploadPayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'AUTH_REQUIRED',
    });
    await context.close();
  });

  it('rejects valid internal service token and JWT without permission through RBAC role', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const signed = await token('viewer');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
      payload: uploadPayload,
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'AUTH_PERMISSION_DENIED',
    });
    await context.close();
  });

  it('allows valid token with permission to reach structural handler', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const signed = await token('manager');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
      },
      payload: uploadPayload,
    });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        success: false,
        code: 'UPLOAD_VALIDATION_FAILED',
      },
    });
    expect(JSON.stringify(body)).not.toContain(signed);
    expect(JSON.stringify(body)).not.toContain('authorization');
    await context.close();
  });

  it('keeps health and version endpoints public when internal routes are enabled', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });

    for (const url of ['/api/health', '/api/live', '/api/ready', '/api/version']) {
      const response = await context.app.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);
    }

    await context.close();
  });

  it('does not leak token or secrets in internal route errors', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const signed = await token('viewer');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      headers: {
        authorization: `Bearer ${signed}`,
        'x-internal-service-token': internalServiceToken,
        cookie: 'session=secret-value',
      },
      payload: uploadPayload,
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(403);
    expect(serialized).not.toContain(signed);
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('Bearer');
    await context.close();
  });
});
