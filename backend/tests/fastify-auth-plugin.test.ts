import { SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';

import {
  requireAuthentication,
  requirePermission,
} from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyInstance } from 'fastify';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { User } from '../api/src/users/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);

async function token(payload: Partial<JwtClaimsPayload> = {}, secretValue = secret): Promise<string> {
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
    .sign(new TextEncoder().encode(secretValue));
}

async function buildAuthTestApp(): Promise<{ app: FastifyInstance; close(): Promise<void> }> {
  const context = await buildTestApp();

  context.app.get('/__test/auth-state', async (request) => ({
    authenticated: request.authenticated,
    actor: request.actor,
    authContext: request.authContext,
    membershipContext: request.membershipContext,
    userContext: request.userContext,
  }));

  context.app.get('/__test/require-auth', async (request) => ({
    actor: requireAuthentication(request),
  }));

  context.app.get('/__test/require-permission', async (request) => {
    requirePermission(request, 'sofia:forget:customer', {
      tenantId: 'tenant_1',
      companyId: 'company-1',
    });

    return { allowed: true };
  });

  context.app.get('/__test/require-denied', async (request) => {
    requirePermission(request, 'sofia:forget:tenant', {
      tenantId: 'tenant_1',
      explicitAllowTenantWide: true,
    });

    return { allowed: true };
  });

  context.app.get('/__test/require-workspace-read', async (request) => {
    requirePermission(request, 'workspace:data:read', {
      tenantId: 'tenant_1',
      companyId: 'company-1',
    });

    return { allowed: true };
  });

  await context.app.ready();

  return {
    app: context.app,
    close: context.close,
  };
}

async function buildAuthTestAppWithoutMembership(): Promise<{ app: FastifyInstance; close(): Promise<void> }> {
  const context = await buildTestApp({}, { membershipFallbackData: { tenantMemberships: [], companyMemberships: [] } });

  context.app.get('/__test/auth-state', async (request) => ({
    authenticated: request.authenticated,
    actor: request.actor,
    authContext: request.authContext,
    membershipContext: request.membershipContext,
    userContext: request.userContext,
  }));

  context.app.get('/__test/require-auth', async (request) => ({
    actor: requireAuthentication(request),
  }));

  await context.app.ready();

  return {
    app: context.app,
    close: context.close,
  };
}

async function buildAuthTestAppWithUsers(users: User[]): Promise<{ app: FastifyInstance; close(): Promise<void> }> {
  const context = await buildTestApp({}, {
    usersFallbackData: { users },
  });

  context.app.get('/__test/auth-state', async (request) => ({
    authenticated: request.authenticated,
    actor: request.actor,
    authContext: request.authContext,
    membershipContext: request.membershipContext,
    userContext: request.userContext,
  }));

  context.app.get('/__test/require-auth', async (request) => ({
    actor: requireAuthentication(request),
  }));

  await context.app.ready();

  return {
    app: context.app,
    close: context.close,
  };
}

function user(id: string, status: User['status'] = 'active'): User {
  return {
    id,
    email: `${id}@dz23.com.br`,
    status,
    profile: { displayName: id },
    createdAt: '2026-07-02T00:00:00.000Z',
    updatedAt: '2026-07-02T00:00:00.000Z',
  };
}

describe('Fastify Auth Plugin', () => {
  it('keeps request anonymous without token', async () => {
    const context = await buildAuthTestApp();
    const response = await context.app.inject('/__test/auth-state');
    const body = response.json();

    expect(body).toMatchObject({ authenticated: false });
    expect(body.actor).toBeUndefined();

    await context.close();
  });

  it('creates actor from valid bearer token', async () => {
    const context = await buildAuthTestApp();
    const membershipSpy = vi.spyOn(context.app.membership, 'resolveMembership');
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });
    const body = response.json();

    expect(body).toMatchObject({
      authenticated: true,
      actor: {
        id: 'user-1',
        role: 'manager',
        tenantId: 'tenant_1',
        companyId: 'company-1',
      },
      membershipContext: {
        actorId: 'user-1',
        tenantId: 'tenant_1',
        allowedCompanyIds: ['company-1'],
        tenantRole: 'manager',
      },
      userContext: {
        userId: 'user-1',
        email: 'user-1@dz23.com.br',
        status: 'active',
      },
    });
    expect(membershipSpy).toHaveBeenCalledTimes(1);
    expect(membershipSpy).toHaveBeenCalledWith(expect.anything(), {
      actorId: 'user-1',
      tenantId: 'tenant_1',
      companyId: 'company-1',
    });

    await context.close();
  });

  it('validates sessionId from access token claims', async () => {
    const context = await buildAuthTestApp();
    const session = await context.app.sessions.createSession({
      userId: 'user-1',
      tenantId: 'tenant_1',
      companyIds: ['company-1'],
      role: 'manager',
      expiresAt: '2099-08-01T00:00:00.000Z',
    });
    const signed = await token({ sessionId: session.id });
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      authenticated: true,
      authContext: {
        sessionId: session.id,
      },
    });

    await context.close();
  });

  it('blocks business unit claims that differ from the authenticated session snapshot', async () => {
    const context = await buildAuthTestApp();
    const session = await context.app.sessions.createSession({
      userId: 'user-1',
      tenantId: 'tenant_1',
      companyIds: ['company-1'],
      allowedBusinessUnitIds: [],
      role: 'manager',
      expiresAt: '2099-08-01T00:00:00.000Z',
    });
    const signed = await token({
      sessionId: session.id,
      allowedBusinessUnitIds: ['22222222-2222-4222-8222-222222222222'],
    });
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_INVALID_TOKEN' });

    await context.close();
  });

  it('blocks revoked sessionId from access token claims', async () => {
    const context = await buildAuthTestApp();
    const session = await context.app.sessions.createSession({
      userId: 'user-1',
      tenantId: 'tenant_1',
      companyIds: ['company-1'],
      role: 'manager',
      expiresAt: '2099-08-01T00:00:00.000Z',
    });
    await context.app.sessions.revokeSession({ sessionId: session.id });
    const signed = await token({ sessionId: session.id });
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'SESSION_REVOKED' });
    expect(serialized).not.toContain(signed);

    await context.close();
  });

  it('blocks expired sessionId from access token claims', async () => {
    const context = await buildAuthTestApp();
    const session = await context.app.sessions.createSession({
      userId: 'user-1',
      tenantId: 'tenant_1',
      companyIds: ['company-1'],
      role: 'manager',
      expiresAt: '2026-07-01T00:00:00.000Z',
    });
    const signed = await token({ sessionId: session.id });
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'SESSION_EXPIRED' });

    await context.close();
  });

  it('blocks valid token when user does not exist before resolving membership', async () => {
    const context = await buildAuthTestAppWithUsers([]);
    const membershipSpy = vi.spyOn(context.app.membership, 'resolveMembership');
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_USER_NOT_FOUND' });
    expect(membershipSpy).not.toHaveBeenCalled();
    expect(serialized).not.toContain(signed);

    await context.close();
  });

  it('blocks suspended users before resolving membership', async () => {
    const context = await buildAuthTestAppWithUsers([user('user-1', 'suspended')]);
    const membershipSpy = vi.spyOn(context.app.membership, 'resolveMembership');
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_USER_INACTIVE' });
    expect(membershipSpy).not.toHaveBeenCalled();

    await context.close();
  });

  it('blocks blocked users before resolving membership', async () => {
    const context = await buildAuthTestAppWithUsers([user('user-1', 'blocked')]);
    const membershipSpy = vi.spyOn(context.app.membership, 'resolveMembership');
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_USER_BLOCKED' });
    expect(membershipSpy).not.toHaveBeenCalled();

    await context.close();
  });

  it('fails when token user id cannot be matched to active user', async () => {
    const context = await buildAuthTestAppWithUsers([user('another-user')]);
    const membershipSpy = vi.spyOn(context.app.membership, 'resolveMembership');
    const signed = await token({ sub: 'user-1' });
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_USER_NOT_FOUND' });
    expect(membershipSpy).not.toHaveBeenCalled();

    await context.close();
  });

  it.each(['users', 'sessions', 'membership'] as const)('SEG-13: sem conseguir ler %s, 503 com "tente de novo"; nunca 401 e nunca libera; depois volta sozinho', async (reader) => {
    const context = await buildAuthTestApp();
    const session = await context.app.sessions.createSession({ userId: 'user-1', tenantId: 'tenant_1', companyIds: ['company-1'], role: 'manager', expiresAt: '2099-08-01T00:00:00.000Z' });
    const signed = await token({ sessionId: session.id });
    const call = (url: string, bearer = signed) => context.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${bearer}` } });
    const outage = Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });
    if (reader === 'users') vi.spyOn(context.app.users, 'validateUserActive').mockRejectedValueOnce(outage).mockRejectedValueOnce(outage);
    if (reader === 'sessions') vi.spyOn(context.app.sessions, 'validateSession').mockRejectedValueOnce(outage).mockRejectedValueOnce(outage);
    if (reader === 'membership') vi.spyOn(context.app.membership, 'resolveMembership').mockRejectedValueOnce(outage).mockRejectedValueOnce(outage);
    for (const url of ['/__test/auth-state', '/__test/require-permission']) {
      const response = await call(url);
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: 'AUTH_TEMPORARILY_UNAVAILABLE', message: 'Não foi possível conferir o seu acesso agora. Tente de novo em instantes.' });
      expect(response.headers['retry-after']).toBe('30');
      expect(response.body).not.toMatch(/57P01|terminating|allowed/u);
    }
    expect((await call('/__test/require-permission')).statusCode).toBe(200);
    expect((await call('/__test/require-permission', `${signed}x`)).json()).toMatchObject({ code: 'AUTH_INVALID_TOKEN' });
    await context.close();
  });

  it('SEG-13: vínculo que não combina com o token continua 401', async () => {
    const context = await buildAuthTestApp();
    const resolve = context.app.membership.resolveMembership.bind(context.app.membership);
    vi.spyOn(context.app.membership, 'resolveMembership').mockImplementation(async (...input) => {
      const resolved = await resolve(...input);
      return resolved.success ? { ...resolved, context: { ...resolved.context, actorId: 'outra-pessoa' } } : resolved;
    });
    const response = await context.app.inject({ method: 'GET', url: '/__test/require-permission', headers: { authorization: `Bearer ${await token()}` } });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_INVALID_TOKEN' });
    await context.close();
  });

  it('fails when UsersService reports token user id mismatch', async () => {
    const context = await buildAuthTestApp();
    const membershipSpy = vi.spyOn(context.app.membership, 'resolveMembership');
    vi.spyOn(context.app.users, 'validateUserActive').mockResolvedValue({
      valid: false,
      code: 'USER_ID_MISMATCH',
      message: 'Token user does not match resolved user.',
    });
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_INVALID_TOKEN' });
    expect(membershipSpy).not.toHaveBeenCalled();

    await context.close();
  });

  it('keeps valid JWT without membership unauthenticated for protected guards', async () => {
    const context = await buildAuthTestAppWithoutMembership();
    const signed = await token();
    const state = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });
    const protectedResponse = await context.app.inject({
      method: 'GET',
      url: '/__test/require-auth',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(state.statusCode).toBe(200);
    expect(state.json()).toMatchObject({ authenticated: false });
    expect(protectedResponse.statusCode).toBe(401);
    expect(protectedResponse.json()).toMatchObject({ code: 'AUTH_REQUIRED' });

    await context.close();
  });

  it('does not allow JWT role to escalate above membership role', async () => {
    const context = await buildAuthTestApp();
    const signed = await token({ role: 'tenant_admin', allowedRoles: ['tenant_admin'] });
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      authenticated: true,
      actor: {
        id: 'user-1',
        role: 'manager',
        membershipRole: 'manager',
      },
    });

    await context.close();
  });

  it('denies tenant divergence through missing membership', async () => {
    const context = await buildAuthTestApp();
    const signed = await token({
      tenantId: 'tenant_2',
      allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_2' }],
    });
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/require-auth',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });

    await context.close();
  });

  it('rejects company claims outside membership', async () => {
    const context = await buildAuthTestApp();
    const signed = await token({
      allowedCompanyIds: [{ companyId: 'company-2', tenantId: 'tenant_1' }],
    });
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_INVALID_TOKEN' });
    expect(serialized).not.toContain(signed);

    await context.close();
  });

  it('rejects malformed bearer header', async () => {
    const context = await buildAuthTestApp();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: 'Bearer one two' },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'AUTH_MALFORMED_HEADER',
    });

    await context.close();
  });

  it('rejects invalid token', async () => {
    const context = await buildAuthTestApp();
    const signed = await token({}, 'different-placeholder-jwt-secret-value');
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'AUTH_INVALID_TOKEN',
    });
    expect(JSON.stringify(response.json())).not.toContain(signed);

    await context.close();
  });

  it('rejects expired token', async () => {
    const context = await buildAuthTestApp();
    const signed = await token({ exp: now - 60 });
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/auth-state',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'AUTH_TOKEN_EXPIRED',
    });

    await context.close();
  });

  it('requireAuthentication blocks anonymous requests', async () => {
    const context = await buildAuthTestApp();
    const response = await context.app.inject('/__test/require-auth');

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'AUTH_REQUIRED',
    });

    await context.close();
  });

  it('requirePermission allows valid permission', async () => {
    const context = await buildAuthTestApp();
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/require-permission',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ allowed: true });

    await context.close();
  });

  it('requirePermission allows operator workspace access within its company', async () => {
    const context = await buildAuthTestApp();
    const signed = await token({
      sub: 'operator-1',
      role: 'operator',
      allowedRoles: ['operator'],
      allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    });
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/require-workspace-read',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ allowed: true });

    await context.close();
  });

  it('requirePermission denies invalid permission', async () => {
    const context = await buildAuthTestApp();
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/require-denied',
      headers: { authorization: `Bearer ${signed}` },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'AUTH_PERMISSION_DENIED',
    });

    await context.close();
  });

  it('health endpoints remain public', async () => {
    const context = await buildAuthTestApp();

    for (const url of ['/api/health', '/api/live', '/api/ready', '/api/version']) {
      const response = await context.app.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);
    }

    await context.close();
  });
});
