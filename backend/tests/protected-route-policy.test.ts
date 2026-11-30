import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import {
  InMemoryRoutePolicyRegistry,
  applyRoutePolicy,
  createDefaultRoutePolicyRegistry,
  futureProtectedRouteContracts,
} from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyInstance } from 'fastify';
import type { JwtClaimsPayload, ProtectedRoutePolicy } from '../api/src/security/index.js';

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

async function buildPolicyTestApp(): Promise<{ app: FastifyInstance; close(): Promise<void> }> {
  const context = await buildTestApp();
  const authenticatedPolicy: ProtectedRoutePolicy = {
    method: 'GET',
    path: '/__test/policy-authenticated',
    mode: 'authenticated',
  };
  const optionalPolicy: ProtectedRoutePolicy = {
    method: 'GET',
    path: '/__test/policy-optional',
    mode: 'optional',
  };
  const permissionPolicy: ProtectedRoutePolicy = {
    method: 'GET',
    path: '/__test/policy-permission',
    mode: 'permission',
    permission: {
      permission: 'sofia:forget:customer',
      context: { tenantId: 'tenant_1', companyId: 'company-1' },
    },
  };
  const deniedPermissionPolicy: ProtectedRoutePolicy = {
    method: 'GET',
    path: '/__test/policy-denied',
    mode: 'permission',
    permission: {
      permission: 'sofia:forget:tenant',
      context: { tenantId: 'tenant_1', explicitAllowTenantWide: true },
    },
  };

  context.app.get('/__test/policy-unknown', async (request) => {
    const match = context.app.routePolicyRegistry.match(request.method, request.url);
    applyRoutePolicy(request, match.policy, match.params);

    return { allowed: true };
  });

  context.app.get('/__test/policy-authenticated', async (request) => {
    applyRoutePolicy(request, authenticatedPolicy);

    return { actor: request.actor };
  });

  context.app.get('/__test/policy-optional', async (request) => {
    applyRoutePolicy(request, optionalPolicy);

    return { authenticated: request.authenticated };
  });

  context.app.get('/__test/policy-permission', async (request) => {
    applyRoutePolicy(request, permissionPolicy);

    return { allowed: true };
  });

  context.app.get('/__test/policy-denied', async (request) => {
    applyRoutePolicy(request, deniedPermissionPolicy);

    return { allowed: true };
  });

  await context.app.ready();

  return {
    app: context.app,
    close: context.close,
  };
}

describe('Protected Route Policy', () => {
  it('registers system routes as public', () => {
    const registry = createDefaultRoutePolicyRegistry();

    expect(registry.match('GET', '/api/health')).toMatchObject({ matched: true, policy: { mode: 'public' } });
    expect(registry.match('GET', '/api/live')).toMatchObject({ matched: true, policy: { mode: 'public' } });
    expect(registry.match('GET', '/api/ready')).toMatchObject({ matched: true, policy: { mode: 'public' } });
    expect(registry.match('GET', '/api/version')).toMatchObject({ matched: true, policy: { mode: 'public' } });
  });

  it('keeps existing health endpoints public', async () => {
    const context = await buildPolicyTestApp();

    for (const url of ['/api/health', '/api/live', '/api/ready', '/api/version']) {
      const response = await context.app.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);
    }

    await context.close();
  });

  it('denies routes without explicit policy by default', async () => {
    const context = await buildPolicyTestApp();
    const response = await context.app.inject('/__test/policy-unknown');

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'AUTH_PERMISSION_DENIED',
    });

    await context.close();
  });

  it('authenticated mode requires actor', async () => {
    const context = await buildPolicyTestApp();
    const anonymous = await context.app.inject('/__test/policy-authenticated');
    const signed = await token();
    const authenticated = await context.app.inject({
      method: 'GET',
      url: '/__test/policy-authenticated',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(authenticated.statusCode).toBe(200);
    expect(authenticated.json()).toMatchObject({
      actor: { id: 'user-1', role: 'manager' },
    });

    await context.close();
  });

  it('permission mode allows valid permission and denies invalid permission', async () => {
    const context = await buildPolicyTestApp();
    const signed = await token();
    const allowed = await context.app.inject({
      method: 'GET',
      url: '/__test/policy-permission',
      headers: { authorization: `Bearer ${signed}` },
    });
    const denied = await context.app.inject({
      method: 'GET',
      url: '/__test/policy-denied',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ allowed: true });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ code: 'AUTH_PERMISSION_DENIED' });

    await context.close();
  });

  it('optional mode accepts anonymous requests', async () => {
    const context = await buildPolicyTestApp();
    const response = await context.app.inject('/__test/policy-optional');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ authenticated: false });

    await context.close();
  });

  it('matches path params structurally', () => {
    const registry = new InMemoryRoutePolicyRegistry();
    registry.register({
      method: 'GET',
      path: '/api/tenants/:tenantId/companies/:companyId',
      mode: 'authenticated',
    });

    expect(registry.match('GET', '/api/tenants/tenant_1/companies/company-1')).toMatchObject({
      matched: true,
      params: {
        tenantId: 'tenant_1',
        companyId: 'company-1',
      },
    });
  });

  it('prefers a static route over an earlier parameter route', () => {
    const registry = new InMemoryRoutePolicyRegistry();
    registry.register({ method: 'GET', path: '/api/inventory/:id', mode: 'authenticated' });
    registry.register({ method: 'GET', path: '/api/inventory/movements', mode: 'permission', permission: {
      permission: 'workspace:data:read', context: { tenantId: 'tenant_1', companyId: 'company-1' },
    } });

    expect(registry.match('GET', '/api/inventory/movements')).toMatchObject({
      matched: true,
      policy: { path: '/api/inventory/movements', mode: 'permission' },
      params: {},
    });
  });

  it('future route contracts are not registered by default and list does not expose secrets', () => {
    const registry = createDefaultRoutePolicyRegistry();
    const serialized = JSON.stringify({
      registered: registry.list(),
      contracts: futureProtectedRouteContracts,
    });

    expect(registry.match('POST', '/api/sofia/forget')).toMatchObject({ matched: false });
    expect(futureProtectedRouteContracts.map((policy) => policy.path)).toEqual([
      '/api/storage/internal-upload',
      '/api/sofia/memory',
      '/api/sofia/forget',
      '/api/admin/platform',
    ]);
    expect(serialized).not.toContain('placeholder-jwt-secret-at-least-32-chars');
    expect(serialized).not.toContain('Bearer');
    expect(serialized).not.toContain('token');
  });
});
