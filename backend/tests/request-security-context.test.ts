import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import {
  buildRequestSecurityContext,
  sanitizeHeaders,
  sanitizeIp,
  sanitizeUserAgent,
  toAuditContext,
} from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyInstance } from 'fastify';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);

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

async function buildContextTestApp(): Promise<{ app: FastifyInstance; close(): Promise<void> }> {
  const context = await buildTestApp();

  context.app.get('/__test/request-context', async (request) => buildRequestSecurityContext(request));

  context.app.get('/__test/request-context-audit', async (request) => (
    toAuditContext(buildRequestSecurityContext(request))
  ));

  context.app.get('/__test/request-context-inconsistent', async (request) => {
    if (request.actor) {
      request.actor = { ...request.actor, tenantId: 'tenant_2' };
    }

    return buildRequestSecurityContext(request);
  });

  context.app.get('/__test/request-context-company-forbidden', async (request) => {
    if (request.actor) {
      request.actor = { ...request.actor, companyId: 'company-2' };
    }

    return buildRequestSecurityContext(request);
  });

  await context.app.ready();

  return {
    app: context.app,
    close: context.close,
  };
}

describe('Request Security Context', () => {
  it('builds anonymous request context', async () => {
    const context = await buildContextTestApp();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/request-context',
      headers: {
        'user-agent': 'Vitest Anonymous',
      },
    });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      actor: { authenticated: false },
      tenant: { allowedCompanyIds: [] },
      routeMethod: 'GET',
      routePath: '/__test/request-context',
    });
    expect(body.requestId).toBeTruthy();
    expect(response.headers['x-request-id']).toBe(body.requestId);

    await context.close();
  });

  it('builds authenticated request context', async () => {
    const context = await buildContextTestApp();
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/request-context',
      headers: {
        authorization: `Bearer ${signed}`,
        'user-agent': 'Vitest Authenticated',
      },
    });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      actor: {
        authenticated: true,
        actorId: 'user-1',
        actorRole: 'manager',
        user: {
          userId: 'user-1',
          email: 'user-1@dz23.com.br',
          status: 'active',
        },
      },
      tenant: {
        tenantId: 'tenant_1',
        companyId: 'company-1',
        allowedCompanyIds: ['company-1'],
      },
      client: {
        userAgent: 'Vitest Authenticated',
      },
    });

    await context.close();
  });

  it('rejects actor inconsistent with authContext', async () => {
    const context = await buildContextTestApp();
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/request-context-inconsistent',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'REQUEST_CONTEXT_ACTOR_INCONSISTENT',
    });

    await context.close();
  });

  it('rejects companyId outside allowedCompanyIds', async () => {
    const context = await buildContextTestApp();
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/request-context-company-forbidden',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'REQUEST_CONTEXT_COMPANY_FORBIDDEN',
    });

    await context.close();
  });

  it('sanitizes and truncates user-agent', () => {
    const userAgent = `agent\r\n${'x'.repeat(300)}`;
    const sanitized = sanitizeUserAgent(userAgent);

    expect(sanitized).not.toContain('\n');
    expect(sanitized).not.toContain('\r');
    expect(sanitized?.length).toBe(240);
  });

  it('redacts sensitive headers', () => {
    const headers = sanitizeHeaders({
      authorization: 'Bearer secret-token',
      cookie: 'session=secret',
      'x-api-key': 'secret',
      'user-agent': 'safe-agent',
    });

    expect(headers.authorization).toBe('[redacted]');
    expect(headers.cookie).toBe('[redacted]');
    expect(headers['x-api-key']).toBe('[redacted]');
    expect(headers['user-agent']).toBe('safe-agent');
  });

  it('toAuditContext does not leak secrets', async () => {
    const context = await buildContextTestApp();
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/request-context-audit',
      headers: {
        authorization: `Bearer ${signed}`,
        cookie: 'session=secret',
        'user-agent': 'Audit Agent',
      },
    });
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      requestId: expect.any(String),
      authenticated: true,
      actorId: 'user-1',
      tenantId: 'tenant_1',
      companyId: 'company-1',
      routeMethod: 'GET',
      routePath: '/__test/request-context-audit',
    });
    expect(serialized).not.toContain(signed);
    expect(serialized).not.toContain('session=secret');
    expect(serialized).not.toContain('authorization');
    expect(serialized).not.toContain('user-1@dz23.com.br');

    await context.close();
  });

  it('handles IP values safely', () => {
    expect(sanitizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(sanitizeIp('2001:db8::1')).toBe('2001:db8::1');
    expect(() => sanitizeIp('invalid ip value')).toThrow(/invalid/u);
  });
});
