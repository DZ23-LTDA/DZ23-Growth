import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { assignableCompanyMembershipRoles, canAssignRole } from '../api/src/membership/index.js';
import { permissionsForRole } from '../api/src/routes/auth/public-auth.handlers.js';

import type { InMemoryMembershipRepositoryData, MembershipRole } from '../api/src/membership/index.js';

/**
 * ADM-SEP (08/12/2026): um único papel de plataforma, `platform_owner` (o que o banco, as RLS e o
 * token já usam). `super_admin` é só apelido legado aceito na leitura. Papel de plataforma nunca
 * nasce de convite ou troca de papel de inquilino, nem quando quem pede é o próprio dono da
 * plataforma (teste negativo pela política e pelas rotas).
 */

const secret = 'placeholder-jwt-secret-at-least-32-chars';

async function token(subject: string, role: string, isPlatformActor = false): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    tenantId: 'tenant_1', role, allowedRoles: [role],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }], isPlatformActor,
  }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(subject).setIssuedAt(now).setExpirationTime(now + 600)
    .sign(new TextEncoder().encode(secret));
}

const tenant = (actorId: string, role: string) => ({ actorId, tenantId: 'tenant_1', role, status: 'active' });
const company = (actorId: string, role: string) => ({ actorId, tenantId: 'tenant_1', companyId: 'company-1', role, status: 'active' });

const membershipData = {
  tenantMemberships: [tenant('owner-1', 'tenant_owner'), tenant('operator-1', 'operator'), tenant('platform_owner-1', 'platform_owner')],
  companyMemberships: [company('owner-1', 'manager'), company('operator-1', 'operator'), company('platform_owner-1', 'platform_owner')],
} as InMemoryMembershipRepositoryData;

const usersData = {
  users: ['owner-1', 'operator-1', 'platform_owner-1'].map((id) => ({
    id, email: `${id}@dz23.com.br`, status: 'active' as const, profile: { displayName: id },
    createdAt: '2026-12-08T00:00:00.000Z', updatedAt: '2026-12-08T00:00:00.000Z',
  })),
};

async function app() {
  return buildTestApp({}, {
    billing: cobrancaComPlano('enterprise', 'tenant_1', 'company-1'),
    membershipFallbackData: structuredClone(membershipData),
    usersFallbackData: structuredClone(usersData),
  } as never);
}

const PLATFORM_ROLES = ['platform_owner', 'system'] as const satisfies readonly MembershipRole[];

describe('ADM-SEP: papel de plataforma não se atribui por papel de inquilino', () => {
  it('a lista de papéis atribuíveis por convite/troca não tem papel de plataforma', () => {
    for (const role of [...PLATFORM_ROLES, 'super_admin']) {
      expect(assignableCompanyMembershipRoles as readonly string[]).not.toContain(role);
    }
  });

  it('a política recusa dar papel de plataforma, mesmo quando quem pede é o dono da plataforma', () => {
    for (const actor of ['platform_owner', 'tenant_owner', 'company_owner', 'company_admin'] as const) {
      for (const role of PLATFORM_ROLES) {
        expect(canAssignRole(actor, role)).toMatchObject({
          allowed: false,
          code: 'USER_PLATFORM_ROLE_NOT_ASSIGNABLE',
          statusCode: 403,
        });
      }
    }
    // Os papéis de empresa continuam atribuíveis por quem pode.
    expect(canAssignRole('platform_owner', 'company_admin').allowed).toBe(true);
    expect(canAssignRole('tenant_owner', 'manager').allowed).toBe(true);
  });

  it('super_admin continua aceito só como apelido de leitura: mesmas permissões do platform_owner', () => {
    expect(permissionsForRole('super_admin')).toEqual(permissionsForRole('platform_owner'));
  });

  it.each([
    ['platform_owner-1', 'platform_owner', true],
    ['owner-1', 'tenant_owner', false],
  ] as const)('pela rota, %s (%s) não convida nem promove ninguém a papel de plataforma', async (subject, role, isPlatformActor) => {
    const context = await app();
    try {
      const auth = { authorization: `Bearer ${await token(subject, role, isPlatformActor)}` };
      for (const asked of ['platform_owner', 'super_admin', 'system', 'tenant_owner']) {
        const invite = await context.app.inject({
          method: 'POST', url: '/api/users/invitations', headers: auth,
          payload: { email: `nova-${asked}@example.com`, name: 'Nova Pessoa', role: asked },
        });
        expect(invite.statusCode, `${asked}: ${invite.body}`).toBe(400);
        const promote = await context.app.inject({
          method: 'PATCH', url: '/api/users/operator-1/membership', headers: auth, payload: { role: asked },
        });
        expect(promote.statusCode, `${asked}: ${promote.body}`).toBe(400);
      }
      const operator = await context.app.inject({ method: 'GET', url: '/api/users/operator-1', headers: auth });
      expect(operator.statusCode, operator.body).toBe(200);
      expect(operator.json().data).toMatchObject({ membershipRole: 'operator', membershipStatus: 'active' });
    } finally {
      await context.close();
    }
  });
});
