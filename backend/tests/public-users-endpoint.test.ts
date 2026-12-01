import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp as buildTestAppBase } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

// D6b: convite, upload e conexão de WhatsApp gastam cota do plano (D18) — sem
// assinatura válida a API recusa com 402. Estes contratos rodam com o plano de mais vagas
// (Performance, chave enterprise: 15 usuários desde a DEC-67), porque o assunto é o convite, não o limite.
const buildTestApp: typeof buildTestAppBase = (overrides = {}, options = {}) =>
  buildTestAppBase(overrides, { billing: cobrancaComPlano('enterprise', 'tenant_1', 'company-1'), ...options });

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);

async function token(payload: Partial<JwtClaimsPayload> = {}, subject = 'platform_owner-1'): Promise<string> {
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
    .setSubject(subject)
    .setIssuedAt(payload.iat ?? now)
    .setExpirationTime(payload.exp ?? now + 3600)
    .sign(new TextEncoder().encode(secret));
}

describe('Public users endpoint', () => {
  it('lists users from company memberships without exposing auth secrets', async () => {
    const context = await buildTestApp();
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/users',
      headers: { authorization: `Bearer ${signed}` },
    });

    await context.close();

    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'platform_owner-1',
        email: 'platform_owner-1@dz23.com.br',
        role: 'platform_owner',
        isPlatformAdmin: true,
      }),
      expect.objectContaining({
        id: 'manager-1',
        role: 'manager',
      }),
    ]));
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('refreshToken');
    expect(serialized).not.toContain(signed);
  });

  it('rejects direct access to users outside the selected company membership', async () => {
    const context = await buildTestApp({}, {
      usersFallbackData: {
        users: [
          {
            id: 'platform_owner-1',
            email: 'platform_owner-1@dz23.com.br',
            status: 'active',
            profile: { displayName: 'Platform Owner' },
            createdAt: '2026-07-02T00:00:00.000Z',
            updatedAt: '2026-07-02T00:00:00.000Z',
          },
          {
            id: 'outside-user',
            email: 'outside-user@dz23.com.br',
            status: 'active',
            profile: { displayName: 'Outside User' },
            createdAt: '2026-07-02T00:00:00.000Z',
            updatedAt: '2026-07-02T00:00:00.000Z',
          },
        ],
      },
    });
    const signed = await token();
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/users/outside-user',
      headers: { authorization: `Bearer ${signed}` },
    });

    await context.close();

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'USER_ACCESS_DENIED' });
  });

  it('updates an existing company membership without exposing auth secrets', async () => {
    const context = await buildTestApp();
    const signed = await token();
    const response = await context.app.inject({
      method: 'PATCH',
      url: '/api/users/manager-1/membership',
      headers: { authorization: `Bearer ${signed}` },
      payload: {
        role: 'accountant',
        status: 'disabled',
      },
    });

    await context.close();

    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toEqual(expect.objectContaining({
      id: 'manager-1',
      role: 'employee',
      membershipRole: 'accountant',
      membershipStatus: 'disabled',
    }));
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('refreshToken');
    expect(serialized).not.toContain(signed);
  });

  it('creates a pending team invitation without exposing credentials', async () => {
    const context = await buildTestApp();
    const signed = await token();
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/users/invitations',
      headers: { authorization: `Bearer ${signed}` },
      payload: {
        email: 'new.lawyer@dz23.com.br',
        name: 'New Lawyer',
        role: 'lawyer',
      },
    });
    const listResponse = await context.app.inject({
      method: 'GET',
      url: '/api/users',
      headers: { authorization: `Bearer ${signed}` },
    });

    await context.close();

    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.user).toEqual(expect.objectContaining({
      email: 'new.lawyer@dz23.com.br',
      membershipRole: 'lawyer',
      membershipStatus: 'invited',
      status: 'pending',
    }));
    expect(listResponse.json().data.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        email: 'new.lawyer@dz23.com.br',
        membershipStatus: 'invited',
      }),
    ]));
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('refreshToken');
    expect(serialized).not.toContain(signed);
  });

  it('accepts a team invitation and activates login without exposing secrets', async () => {
    const context = await buildTestApp();
    const signed = await token();
    const inviteResponse = await context.app.inject({
      method: 'POST',
      url: '/api/users/invitations',
      headers: { authorization: `Bearer ${signed}` },
      payload: {
        email: 'invited.operator@dz23.com.br',
        name: 'Invited Operator',
        role: 'operator',
      },
    });
    const acceptUrl = new URL(inviteResponse.json().data.invitation.acceptUrl);
    const inviteToken = acceptUrl.searchParams.get('token') ?? '';
    const previewResponse = await context.app.inject({
      method: 'GET',
      url: `/api/auth/invitations/${encodeURIComponent(inviteToken)}/preview`,
    });
    const weakPasswordResponse = await context.app.inject({
      method: 'POST',
      url: `/api/auth/invitations/${encodeURIComponent(inviteToken)}/accept`,
      payload: {
        name: 'Invited Operator',
        password: 'short123',
        acceptTerms: true,
      },
    });
    const acceptResponse = await context.app.inject({
      method: 'POST',
      url: `/api/auth/invitations/${encodeURIComponent(inviteToken)}/accept`,
      payload: {
        name: 'Invited Operator',
        password: 'InvitedStrong#2026',
        acceptTerms: true,
      },
    });
    const loginResponse = await context.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'invited.operator@dz23.com.br',
        password: 'InvitedStrong#2026',
      },
    });
    const reusedAcceptResponse = await context.app.inject({
      method: 'POST',
      url: `/api/auth/invitations/${encodeURIComponent(inviteToken)}/accept`,
      payload: {
        name: 'Invited Operator',
        password: 'InvitedStrong#2026',
        acceptTerms: true,
      },
    });

    await context.close();

    const serialized = JSON.stringify({
      preview: previewResponse.json(),
      accept: acceptResponse.json(),
      reused: reusedAcceptResponse.json(),
    });

    expect(previewResponse.statusCode).toBe(200);
    expect(weakPasswordResponse.statusCode).toBe(400);
    expect(weakPasswordResponse.json()).toEqual(expect.objectContaining({
      error: expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    }));
    expect(previewResponse.json().data.user).toMatchObject({
      email: 'invited.operator@dz23.com.br',
      status: 'pending',
    });
    expect(acceptResponse.statusCode).toBe(200);
    expect(acceptResponse.json().data).toMatchObject({
      accepted: true,
      user: {
        email: 'invited.operator@dz23.com.br',
        status: 'active',
      },
      role: 'operator',
    });
    expect(loginResponse.statusCode).toBe(200);
    expect(loginResponse.json().success).toBe(true);
    expect(reusedAcceptResponse.statusCode).toBe(404);
    expect(serialized).not.toContain('InvitedStrong#2026');
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('refreshToken');
    expect(serialized).not.toContain(signed);
  });

  it('does not allow protected memberships to be changed through the public users route', async () => {
    const context = await buildTestApp();
    const signed = await token({
      role: 'tenant_admin',
      allowedRoles: ['tenant_admin'],
      isPlatformActor: false,
    }, 'tenant_admin-1');
    const response = await context.app.inject({
      method: 'PATCH',
      url: '/api/users/platform_owner-1/membership',
      headers: { authorization: `Bearer ${signed}` },
      payload: {
        role: 'viewer',
      },
    });

    await context.close();

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'USER_MEMBERSHIP_PROTECTED' });
  });
});
