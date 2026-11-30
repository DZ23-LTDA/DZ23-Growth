import { z } from 'zod';
import { describe, expect, it } from 'vitest';

import { JwtTokenIssuer } from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTrustProxyPolicy } from '../api/src/app.js';
import { buildTestApp } from './helpers/app.js';

describe('API foundation', () => {
  it('trusts only explicitly allowlisted direct proxy addresses and rejects public or forwarded hops', () => {
    expect(buildTrustProxyPolicy(0)).toBe(false);
    expect(() => buildTrustProxyPolicy(2, ['10.0.2.19'])).toThrow('TRUST_PROXY_SINGLE_HOP_REQUIRED');
    expect(() => buildTrustProxyPolicy(1)).toThrow('TRUST_PROXY_ADDRESS_ALLOWLIST_REQUIRED');
    const policy = buildTrustProxyPolicy(1, ['10.0.2.19', 'fd87:e96:4930::13']);
    expect(policy).not.toBe(false);
    if (policy === false) throw new Error('TRUST_PROXY_POLICY_REQUIRED');
    expect(policy('10.0.2.19', 0)).toBe(true);
    expect(policy('::ffff:10.0.2.19', 0)).toBe(true);
    expect(policy('fd87:e96:4930::13', 0)).toBe(true);
    expect(policy('10.0.2.20', 0)).toBe(false);
    expect(policy('172.18.0.2', 0)).toBe(false);
    expect(policy('203.0.113.10', 0)).toBe(false);
    expect(policy('172.18.0.2', 1)).toBe(false);
  });

  it('exposes a verifier probe only to the authenticated internal service', async () => {
    const context = await buildTestApp();
    const unauthenticated = await context.app.inject({ method: 'GET', url: '/api/internal/rotation-verifier/probe' });
    const authenticated = await context.app.inject({
      method: 'GET',
      url: '/api/internal/rotation-verifier/probe',
      headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' },
    });

    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.json()).toMatchObject({ code: 'INTERNAL_SERVICE_AUTH_REQUIRED' });
    expect(authenticated.statusCode).toBe(200);
    expect(authenticated.json()).toMatchObject({
      success: true,
      data: { status: 'authenticated', purpose: 'rotation-verifier', serviceName: 'dz23-internal', build: expect.any(String) },
    });
    await context.close();
  });

  it('wraps success responses and propagates request ids', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-request-id': 'incoming-request-id' },
    });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-request-id']).toBe('incoming-request-id');
    expect(body.success).toBe(true);
    expect(body.requestId).toBe('incoming-request-id');
    expect(body.timestamp).toEqual(expect.any(String));
    expect(body.data.status).toBe('ok');

    await context.close();
  });

  it('generates a request id when one is not provided', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/live' });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-request-id']).toEqual(expect.any(String));
    expect(body.requestId).toBe(response.headers['x-request-id']);

    await context.close();
  });

  it('returns standardized 404 and 405 errors', async () => {
    const context = await buildTestApp();
    const notFound = await context.app.inject({ method: 'GET', url: '/missing' });
    const methodNotAllowed = await context.app.inject({ method: 'POST', url: '/api/health' });

    expect(notFound.statusCode).toBe(404);
    expect(notFound.json()).toMatchObject({
      success: false,
      code: 'ROUTE_NOT_FOUND',
      requestId: expect.any(String),
      timestamp: expect.any(String),
      details: {},
    });
    expect(methodNotAllowed.statusCode).toBe(405);
    expect(methodNotAllowed.json().code).toBe('METHOD_NOT_ALLOWED');

    await context.close();
  });

  it('normalizes ZodError and internal errors', async () => {
    const context = await buildTestApp();
    context.app.get('/test/zod-error', async () => z.object({ name: z.string() }).parse({}));
    context.app.get('/test/internal-error', async () => {
      throw new Error('private implementation detail');
    });

    const zodError = await context.app.inject({ method: 'GET', url: '/test/zod-error' });
    const internalError = await context.app.inject({ method: 'GET', url: '/test/internal-error' });

    expect(zodError.statusCode).toBe(400);
    expect(zodError.json()).toMatchObject({
      success: false,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed.',
      details: { issues: expect.any(Array) },
    });
    expect(internalError.statusCode).toBe(500);
    expect(internalError.json()).toMatchObject({
      success: false,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal server error.',
    });

    await context.close();
  });

  it('returns health, live, ready, and version endpoints without real services', async () => {
    const context = await buildTestApp();
    const urls = ['/api/health', '/api/live', '/api/ready', '/api/version'];
    const responses = await Promise.all(urls.map((url) => context.app.inject({ method: 'GET', url })));

    for (const response of responses) {
      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);
    }

    expect(responses[2]?.json().data).toEqual({
      status: 'ready',
      version: expect.any(String),
      build: expect.any(String),
      timestamp: expect.any(String),
    });

    await context.close();
  });

  it('keeps detailed readiness behind internal service authentication', async () => {
    const context = await buildTestApp();
    const unauthenticated = await context.app.inject({ method: 'GET', url: '/api/internal/ready' });
    const authenticated = await context.app.inject({
      method: 'GET',
      url: '/api/internal/ready',
      headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' },
    });

    expect(unauthenticated.statusCode).toBe(401);
    expect(authenticated.statusCode).toBe(200);
    expect(authenticated.json().data).toMatchObject({
      status: 'ready',
      database: { status: 'disconnected' },
      redis: { status: 'disconnected' },
      storage: { status: 'disconnected' },
    });
    await context.close();
  });

  it('returns generic public readiness details on production 503', async () => {
    const context = await buildTestApp({ NODE_ENV: 'production' });
    const response = await context.app.inject({ method: 'GET', url: '/api/ready' });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'SERVICE_NOT_READY',
      details: { status: 'not_ready', version: expect.any(String), build: expect.any(String), timestamp: expect.any(String) },
    });
    for (const forbidden of ['database', 'redis', 'storage', 'pool', 'bucket', 'repository', 'provider', 'latencyMs']) {
      expect(serialized).not.toContain(forbidden);
    }
    await context.close();
  });

  it('sets security middleware headers, CORS, and removes x-powered-by', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({
      method: 'OPTIONS',
      url: '/api/health',
      headers: {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'GET',
      },
    });

    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(response.headers['access-control-allow-methods']).toContain('PUT');
    expect(response.headers['access-control-allow-methods']).toContain('PATCH');
    expect(response.headers['access-control-allow-methods']).toContain('DELETE');
    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(response.headers['content-security-policy']).toEqual(expect.any(String));

    await context.close();
  });

  it('allows the configured DZ23 production origins without using wildcard CORS', async () => {
    const expectedAllowedOrigins = [
      'https://dz23.com.br',
      'https://www.dz23.com.br',
      'https://app.dz23.com.br',
      'https://id-preview--1d487777-f455-4d97-b056-e2cd70cc8671.lovable.app',
      'http://localhost:8080',
      'http://localhost:5173',
    ];
    const context = await buildTestApp({
      CORS_ORIGIN: [
        'https://app.dz23.com.br',
        'https://id-preview--1d487777-f455-4d97-b056-e2cd70cc8671.lovable.app',
        'http://localhost:8080',
        'http://localhost:5173',
      ].join(','),
      APP_PUBLIC_URL: 'https://app.dz23.com.br',
      BILLING_RETURN_URL_ORIGINS: 'https://dz23.com.br,https://www.dz23.com.br,https://app.dz23.com.br',
    });

    const allowedResponses = await Promise.all(expectedAllowedOrigins.map((origin) => context.app.inject({
      method: 'OPTIONS',
      url: '/api/auth/login',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,authorization,x-tenant-id,x-request-id,idempotency-key',
      },
    })));
    const denied = await context.app.inject({
      method: 'OPTIONS',
      url: '/api/auth/login',
      headers: {
        origin: 'https://evil.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });

    for (const [index, response] of allowedResponses.entries()) {
      const origin = expectedAllowedOrigins[index];
      expect(response.statusCode).toBe(204);
      expect(response.headers['access-control-allow-origin']).toBe(origin);
      expect(response.headers['access-control-allow-origin']).not.toBe('*');
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(response.headers['access-control-allow-headers']).toContain('x-tenant-id');
      expect(response.headers['access-control-allow-headers']).toContain('x-request-id');
      expect(response.headers['access-control-allow-headers']).toContain('idempotency-key');
    }
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();

    await context.close();
  });

  it('does not allow wildcard CORS with credentials', async () => {
    const context = await buildTestApp({
      CORS_ORIGIN: '*',
      APP_PUBLIC_URL: 'https://app.dz23.com.br',
      BILLING_RETURN_URL_ORIGINS: '',
    });

    const allowedCanonical = await context.app.inject({
      method: 'OPTIONS',
      url: '/api/auth/login',
      headers: {
        origin: 'https://app.dz23.com.br',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,authorization',
      },
    });
    const unknown = await context.app.inject({
      method: 'OPTIONS',
      url: '/api/auth/login',
      headers: {
        origin: 'https://unknown.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });

    expect(allowedCanonical.statusCode).toBe(204);
    expect(allowedCanonical.headers['access-control-allow-origin']).toBe('https://app.dz23.com.br');
    expect(allowedCanonical.headers['access-control-allow-origin']).not.toBe('*');
    expect(allowedCanonical.headers['access-control-allow-credentials']).toBe('true');
    expect(unknown.headers['access-control-allow-origin']).toBeUndefined();

    await context.close();
  });

  it('allows REST write methods used by the frontend workspace API', async () => {
    const context = await buildTestApp({
      CORS_ORIGIN: 'https://app.dz23.com.br',
      APP_PUBLIC_URL: 'https://app.dz23.com.br',
      BILLING_RETURN_URL_ORIGINS: 'https://www.dz23.com.br,https://app.dz23.com.br',
    });

    const response = await context.app.inject({
      method: 'OPTIONS',
      url: '/api/workspace/recents',
      headers: {
        origin: 'https://www.dz23.com.br',
        'access-control-request-method': 'PUT',
        'access-control-request-headers': 'content-type,x-request-id,idempotency-key,authorization',
      },
    });

    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('https://www.dz23.com.br');
    expect(response.headers['access-control-allow-methods']).toContain('PUT');

    await context.close();
  });

  it('keeps CORS headers when authentication rejects an expired or invalid token', async () => {
    const context = await buildTestApp({
      CORS_ORIGIN: 'https://app.dz23.com.br',
      APP_PUBLIC_URL: 'https://app.dz23.com.br',
      BILLING_RETURN_URL_ORIGINS: 'https://www.dz23.com.br,https://app.dz23.com.br',
    });

    const response = await context.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: {
        origin: 'https://www.dz23.com.br',
        authorization: 'Bearer invalid-token',
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers['access-control-allow-origin']).toBe('https://www.dz23.com.br');
    expect(response.headers['access-control-allow-credentials']).toBe('true');

    await context.close();
  });

  it('authenticates OAuth operation mutations before validating their bodies', async () => {
    const context = await buildTestApp();
    const routes = [
      '/api/integrations/google/calendar/events',
    ];

    for (const url of routes) {
      const response = await context.app.inject({ method: 'POST', url });
      expect(response.statusCode, url).toBe(401);
    }

    await context.close();
  });

  it('authenticates integration operations before validating their bodies', async () => {
    const context = await buildTestApp();
    const routes = [
      { method: 'PUT' as const, url: '/api/integration-connections/meta_whatsapp/credentials' },
      { method: 'PUT' as const, url: '/api/integration-connections/ollama_cloud/credentials' },
      { method: 'PUT' as const, url: '/api/integration-connections/resend/credentials' },
      { method: 'PUT' as const, url: '/api/integration-connections/smtp/credentials' },
      { method: 'PUT' as const, url: '/api/integration-connections/focus_nfe' },
      { method: 'PUT' as const, url: '/api/integration-connections/evolution' },
      { method: 'PUT' as const, url: '/api/integration-connections/deepseek' },
      { method: 'POST' as const, url: '/api/integration-connections/resend/emails' },
      { method: 'POST' as const, url: '/api/integration-connections/smtp/emails' },
    ];

    for (const route of routes) {
      const response = await context.app.inject({
        ...route,
        payload: {},
      });
      expect(response.statusCode, route.url).toBe(401);
    }

    await context.close();
  });

  it('does not expose removed Telephony, Telnyx, or Traccar runtime routes', async () => {
    const context = await buildTestApp();
    const removedRoutes = [
      { method: 'GET' as const, url: '/api/telephony/readiness' },
      { method: 'PUT' as const, url: '/api/integration-connections/traccar/credentials' },
      { method: 'PUT' as const, url: '/api/integration-connections/telnyx/credentials' },
      { method: 'POST' as const, url: '/api/webhooks/integrations/telnyx/11111111-1111-4111-8111-111111111111' },
      { method: 'POST' as const, url: '/api/webhooks/integrations/traccar/11111111-1111-4111-8111-111111111111' },
      { method: 'GET' as const, url: '/api/internal/telephony/connections/11111111-1111-4111-8111-111111111111/bootstrap' },
      { method: 'POST' as const, url: '/api/internal/telephony/respond' },
      { method: 'POST' as const, url: '/api/internal/telephony/evidence' },
    ];

    for (const route of removedRoutes) {
      const response = await context.app.inject({ ...route, payload: route.method === 'POST' || route.method === 'PUT' ? {} : undefined });
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(404);
      expect(response.json()).toMatchObject({ code: 'ROUTE_NOT_FOUND' });
    }

    await context.close();
  });

  it('does not expose integration routes of providers removed from the v1 scope', async () => {
    const context = await buildTestApp();
    const removedRoutes = [
      { method: 'PUT' as const, url: '/api/integration-connections/woocommerce/credentials' },
      { method: 'PUT' as const, url: '/api/integration-connections/ollama/credentials' },
      { method: 'PUT' as const, url: '/api/integration-connections/serasa_experian/credentials' },
      { method: 'PUT' as const, url: '/api/integration-connections/monetizze/credentials' },
      { method: 'GET' as const, url: '/api/integrations/slack/channels' },
      { method: 'GET' as const, url: '/api/integrations/hubspot/contacts' },
      { method: 'GET' as const, url: '/api/integrations/shopify/products' },
      { method: 'POST' as const, url: '/api/public/integrations/monetizze/webhooks/11111111-1111-4111-8111-111111111111' },
      { method: 'POST' as const, url: '/api/integrations/google/gmail/send' },
      { method: 'POST' as const, url: '/api/integrations/google/drive/files' },
      { method: 'POST' as const, url: '/api/integrations/microsoft/mail/send' },
      { method: 'GET' as const, url: '/api/integrations/meta-business/pages' },
      { method: 'POST' as const, url: '/api/public-lookups/vehicles/ABC1D23' },
      { method: 'POST' as const, url: '/api/public-lookups/imei/356938035643809' },
    ];

    for (const route of removedRoutes) {
      const response = await context.app.inject({ ...route, payload: route.method === 'POST' || route.method === 'PUT' ? {} : undefined });
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(404);
      expect(response.json()).toMatchObject({ code: 'ROUTE_NOT_FOUND' });
    }

    await context.close();
  });

  it('does not expose routes of modules removed from the v1 scope (F0-B2/B3)', async () => {
    const context = await buildTestApp();
    // Os caminhos são montados por partes para o guarda de escopo acusar só referência viva.
    const id = '11111111-1111-4111-8111-111111111111';
    const removedRoutes = [
      { method: 'GET' as const, url: ['/api/', 'track', 'ing/devices'].join('') },
      { method: 'GET' as const, url: ['/api/', 'track', 'ing/field/teams'].join('') },
      { method: 'POST' as const, url: ['/api/', 'track', 'ing/field/sessions/start'].join('') },
      { method: 'POST' as const, url: ['/api/', 'track', 'ing/field/locations/batch'].join('') },
      { method: 'GET' as const, url: ['/api/', 'sign', '/envelopes'].join('') },
      { method: 'POST' as const, url: ['/api/', 'sign', '/envelopes/', id, '/activate'].join('') },
      { method: 'GET' as const, url: ['/api/', 'sign', '/templates'].join('') },
      { method: 'GET' as const, url: ['/api/', 'camp', 'aigns'].join('') },
      { method: 'POST' as const, url: ['/api/', 'camp', 'aigns/', id, '/dispatch'].join('') },
      { method: 'POST' as const, url: ['/api/', 'lead', '-recovery/scan'].join('') },
      { method: 'GET' as const, url: ['/api/', 'device', '-hub/agents'].join('') },
      { method: 'POST' as const, url: ['/api/', 'device', '-hub/agent/pair'].join('') },
      { method: 'GET' as const, url: ['/api/', 'cell', 'store/financing/contracts'].join('') },
      { method: 'POST' as const, url: ['/api/', 'credit', '/installments/', id, '/pay'].join('') },
      { method: 'GET' as const, url: ['/api/', 'credit', '-borrowers/', id].join('') },
      { method: 'POST' as const, url: ['/api/', 'gym', '/collections/run'].join('') },
      { method: 'POST' as const, url: ['/api/', 'gas', '-water-deliveries/', id, '/complete'].join('') },
    ];

    for (const route of removedRoutes) {
      const response = await context.app.inject({ ...route, payload: route.method === 'POST' || route.method === 'PUT' ? {} : undefined });
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(404);
      expect(response.json()).toMatchObject({ code: 'ROUTE_NOT_FOUND' });
    }

    await context.close();
  });

  it('applies the structural rate limit middleware', async () => {
    const context = await buildTestApp({ RATE_LIMIT_MAX: '1' });
    const first = await context.app.inject({ method: 'GET', url: '/api/health' });
    const second = await context.app.inject({ method: 'GET', url: '/api/health' });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);

    await context.close();
  });

  it('isolates valid authenticated sessions while preserving the global limit', async () => {
    const context = await buildTestApp({ RATE_LIMIT_MAX: '1' });
    const issuer = new JwtTokenIssuer(createJwtAuthConfig(context.config));
    const createToken = async (userId: string) => {
      const session = await context.sessions.createSession({
        userId,
        tenantId: 'tenant_1',
        companyIds: ['company-1'],
        role: 'manager',
        metadata: {},
        expiresAt: '2099-08-01T00:00:00.000Z',
      });
      return issuer.issueAccessToken({ session, allowedRoles: ['manager'] });
    };
    const firstToken = await createToken('user-1');
    const secondToken = await createToken('user-1');
    const request = (token: string) => context.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });

    expect((await request(firstToken)).statusCode).toBe(200);
    expect((await request(firstToken)).statusCode).toBe(429);
    expect((await request(secondToken)).statusCode).toBe(200);

    await context.close();
  });

  it('ignores spoofed forwarded client IPs when no trusted proxy hop is configured', async () => {
    const context = await buildTestApp({ RATE_LIMIT_MAX: '1', TRUST_PROXY_HOPS: '0' });
    const first = await context.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-forwarded-for': '1.1.1.1' },
    });
    const second = await context.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-forwarded-for': '8.8.8.8' },
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);

    await context.close();
  });

  it('separates login rate-limit buckets by client IP behind the direct allowlisted proxy', async () => {
    const context = await buildTestApp({ RATE_LIMIT_MAX: '1', TRUST_PROXY_HOPS: '1', TRUST_PROXY_ADDRESSES: '127.0.0.1' });
    const request = (ip: string) => context.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': ip },
      payload: { email: 'unknown@example.invalid', password: 'test-password' },
    });

    expect((await request('198.51.100.10')).statusCode).toBe(401);
    expect((await request('203.0.113.20')).statusCode).toBe(401);
    expect((await request('198.51.100.10')).statusCode).toBe(429);

    await context.close();
  });

  it('does not let forwarded-chain prefixes split the client rate-limit bucket', async () => {
    const context = await buildTestApp({ RATE_LIMIT_MAX: '1', TRUST_PROXY_HOPS: '1', TRUST_PROXY_ADDRESSES: '127.0.0.1' });
    const request = (forwardedFor: string) => context.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': forwardedFor },
      payload: { email: 'unknown@example.invalid', password: 'test-password' },
    });

    expect((await request('203.0.113.5, 198.51.100.10')).statusCode).toBe(401);
    expect((await request('192.0.2.6, 198.51.100.10')).statusCode).toBe(429);

    await context.close();
  });

  it('keeps CORS headers on rate limited responses for allowed frontend origins', async () => {
    const context = await buildTestApp({
      RATE_LIMIT_MAX: '1',
      CORS_ORIGIN: 'https://app.dz23.com.br',
      APP_PUBLIC_URL: 'https://app.dz23.com.br',
    });
    const headers = { origin: 'https://app.dz23.com.br' };
    const first = await context.app.inject({ method: 'GET', url: '/api/health', headers });
    const second = await context.app.inject({ method: 'GET', url: '/api/health', headers });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);
    expect(second.headers['access-control-allow-origin']).toBe('https://app.dz23.com.br');
    expect(second.headers['access-control-allow-credentials']).toBe('true');
    expect(second.headers['access-control-allow-methods']).toContain('PATCH');

    await context.close();
  });

  it('does not rate limit CORS preflight requests for allowed frontend origins', async () => {
    const context = await buildTestApp({
      RATE_LIMIT_MAX: '1',
      CORS_ORIGIN: 'https://app.dz23.com.br',
      APP_PUBLIC_URL: 'https://app.dz23.com.br',
    });
    const preflightHeaders = {
      origin: 'https://app.dz23.com.br',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type,authorization,x-tenant-id,x-request-id,idempotency-key',
    };

    const firstGet = await context.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'https://app.dz23.com.br' },
    });
    const rateLimitedGet = await context.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'https://app.dz23.com.br' },
    });
    const firstPreflight = await context.app.inject({
      method: 'OPTIONS',
      url: '/api/auth/login',
      headers: preflightHeaders,
    });
    const secondPreflight = await context.app.inject({
      method: 'OPTIONS',
      url: '/api/auth/login',
      headers: preflightHeaders,
    });

    expect(firstGet.statusCode).toBe(200);
    expect(rateLimitedGet.statusCode).toBe(429);
    expect(firstPreflight.statusCode).toBe(204);
    expect(secondPreflight.statusCode).toBe(204);
    expect(secondPreflight.headers['access-control-allow-origin']).toBe('https://app.dz23.com.br');
    expect(secondPreflight.headers['access-control-allow-credentials']).toBe('true');
    expect(secondPreflight.headers['access-control-allow-headers']).toContain('authorization');
    expect(secondPreflight.headers['retry-after']).toBeUndefined();

    await context.close();
  });
});
