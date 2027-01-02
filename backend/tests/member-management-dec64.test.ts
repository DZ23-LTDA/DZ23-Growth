import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import {
  canAssignRole,
  canChangeMember,
  canManageMembers,
  countOtherActiveAdmins,
  keepsCompanyAdministrable,
} from '../api/src/membership/index.js';

import type { InMemoryMembershipRepositoryData } from '../api/src/membership/index.js';

/**
 * DEC-64 (F0-G, achado A1 da revisão focada): convite e troca/revogação de papel só por
 * dono ou administrador, sem atribuir papel acima do próprio, sem mexer em quem está no
 * mesmo nível ou acima (exceto o dono) e sem deixar a empresa sem administrador.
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
const company = (actorId: string, role: string, status = 'active') => ({ actorId, tenantId: 'tenant_1', companyId: 'company-1', role, status });

// owner-1 é dono do inquilino; admin-a e admin-b são administradores da empresa;
// manager-1 é gerente; operator-1 é operador.
const membershipFallbackData = {
  tenantMemberships: [
    tenant('owner-1', 'tenant_owner'),
    tenant('admin-a', 'operator'),
    tenant('admin-b', 'operator'),
    tenant('manager-1', 'manager'),
    tenant('operator-1', 'operator'),
    tenant('platform_owner-1', 'platform_owner'),
  ],
  companyMemberships: [
    company('owner-1', 'manager'),
    company('admin-a', 'company_admin'),
    company('admin-b', 'company_admin'),
    company('manager-1', 'manager'),
    company('operator-1', 'operator'),
    company('platform_owner-1', 'platform_owner'),
  ],
} as InMemoryMembershipRepositoryData;

const usersFallbackData = {
  users: ['owner-1', 'admin-a', 'admin-b', 'manager-1', 'operator-1', 'platform_owner-1', 'ex-owner'].map((id) => ({
    id, email: `${id}@dz23.com.br`, status: 'active' as const, profile: { displayName: id },
    createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z',
  })),
};

async function app(data: InMemoryMembershipRepositoryData = membershipFallbackData) {
  return buildTestApp({}, {
    // Plano com folga de vagas: o assunto aqui é papel, não limite. Desde a DEC-67 o
    // Avançado (business) tem 5 usuários; o Performance (enterprise) tem 15.
    billing: cobrancaComPlano('enterprise', 'tenant_1', 'company-1'),
    membershipFallbackData: structuredClone(data),
    usersFallbackData: structuredClone(usersFallbackData),
  } as never);
}

const invite = (role: string, email = 'nova-pessoa@example.com') => ({ email, name: 'Nova Pessoa', role });

describe('DEC-64 policy', () => {
  it('only owners and administrators manage members', () => {
    for (const role of ['tenant_owner', 'tenant_admin', 'company_owner', 'company_admin', 'platform_owner'] as const) {
      expect(canManageMembers(role).allowed).toBe(true);
    }
    for (const role of ['manager', 'operator', 'viewer', 'lawyer', 'accountant'] as const) {
      expect(canManageMembers(role)).toMatchObject({ allowed: false, code: 'USER_MANAGEMENT_FORBIDDEN', statusCode: 403 });
    }
  });

  it('never assigns a role above the actor, equal is allowed', () => {
    expect(canAssignRole('company_admin', 'company_admin').allowed).toBe(true);
    expect(canAssignRole('company_admin', 'manager').allowed).toBe(true);
    expect(canAssignRole('company_admin', 'tenant_admin')).toMatchObject({ allowed: false, code: 'USER_ROLE_ABOVE_ACTOR' });
    expect(canAssignRole('operator', 'viewer')).toMatchObject({ allowed: false, code: 'USER_MANAGEMENT_FORBIDDEN' });
  });

  it('changes only members below the actor; owners also change equals', () => {
    expect(canChangeMember('company_admin', 'manager').allowed).toBe(true);
    expect(canChangeMember('company_admin', 'company_admin')).toMatchObject({ allowed: false, code: 'USER_MEMBER_RANK_PROTECTED' });
    expect(canChangeMember('company_admin', 'tenant_admin')).toMatchObject({ allowed: false, code: 'USER_MEMBER_RANK_PROTECTED' });
    expect(canChangeMember('tenant_admin', 'company_admin').allowed).toBe(true);
    expect(canChangeMember('tenant_owner', 'tenant_admin').allowed).toBe(true);
    expect(canChangeMember('company_owner', 'company_owner').allowed).toBe(true);
    expect(canChangeMember('company_owner', 'tenant_owner')).toMatchObject({ allowed: false });
  });

  it('keeps at least one active owner or administrator', () => {
    const base = { targetEffectiveRoleBefore: 'company_admin', statusBefore: 'active' } as const;
    expect(keepsCompanyAdministrable({ ...base, targetEffectiveRoleAfter: 'company_admin', statusAfter: 'revoked', remainingAdmins: 0 }))
      .toMatchObject({ allowed: false, code: 'USER_LAST_ADMIN_REQUIRED', statusCode: 409 });
    expect(keepsCompanyAdministrable({ ...base, targetEffectiveRoleAfter: 'operator', statusAfter: 'active', remainingAdmins: 0 }))
      .toMatchObject({ allowed: false, code: 'USER_LAST_ADMIN_REQUIRED' });
    expect(keepsCompanyAdministrable({ ...base, targetEffectiveRoleAfter: 'company_admin', statusAfter: 'revoked', remainingAdmins: 1 }).allowed).toBe(true);
    expect(keepsCompanyAdministrable({ ...base, targetEffectiveRoleAfter: 'company_admin', statusAfter: 'active', remainingAdmins: 0 }).allowed).toBe(true);
    expect(keepsCompanyAdministrable({ targetEffectiveRoleBefore: 'operator', targetEffectiveRoleAfter: 'operator', statusBefore: 'active', statusAfter: 'revoked', remainingAdmins: 0 }).allowed).toBe(true);
  });
});

describe('DEC-64 routes: POST /api/users/invitations and PATCH /api/users/:id/membership', () => {
  it('operator and manager cannot invite nor change members (403)', async () => {
    const context = await app();
    try {
      for (const [subject, role] of [['operator-1', 'operator'], ['manager-1', 'manager']] as const) {
        const auth = { authorization: `Bearer ${await token(subject, role)}` };
        const asAdmin = await context.app.inject({ method: 'POST', url: '/api/users/invitations', headers: auth, payload: invite('company_admin') });
        const asOperator = await context.app.inject({ method: 'POST', url: '/api/users/invitations', headers: auth, payload: invite('viewer', `${subject}-convida@example.com`) });
        const revoke = await context.app.inject({ method: 'PATCH', url: '/api/users/admin-a/membership', headers: auth, payload: { status: 'revoked' } });
        const promote = await context.app.inject({ method: 'PATCH', url: '/api/users/operator-1/membership', headers: auth, payload: { role: 'company_admin' } });
        for (const response of [asAdmin, asOperator, revoke, promote]) {
          expect(response.statusCode, response.body).toBe(403);
        }
        expect(asAdmin.json()).toMatchObject({ code: 'USER_MANAGEMENT_FORBIDDEN' });
      }
      const ownerAuth = { authorization: `Bearer ${await token('owner-1', 'tenant_owner')}` };
      const adminA = await context.app.inject({ method: 'GET', url: '/api/users/admin-a', headers: ownerAuth });
      const operator = await context.app.inject({ method: 'GET', url: '/api/users/operator-1', headers: ownerAuth });
      expect(adminA.json().data).toMatchObject({ membershipRole: 'company_admin', membershipStatus: 'active' });
      expect(operator.json().data).toMatchObject({ membershipRole: 'operator', membershipStatus: 'active' });
    } finally {
      await context.close();
    }
  });

  it('a company administrator invites another administrator (equal role) but not above, and changes members below', async () => {
    const context = await app();
    try {
      const auth = { authorization: `Bearer ${await token('admin-a', 'manager')}` };
      const peer = await context.app.inject({ method: 'POST', url: '/api/users/invitations', headers: auth, payload: invite('company_admin') });
      expect(peer.statusCode, peer.body).toBe(200);
      expect(peer.json().data.user).toMatchObject({ membershipRole: 'company_admin', membershipStatus: 'invited' });
      const operator = await context.app.inject({ method: 'PATCH', url: '/api/users/operator-1/membership', headers: auth, payload: { role: 'viewer' } });
      expect(operator.statusCode, operator.body).toBe(200);
      expect(operator.json().data).toMatchObject({ membershipRole: 'viewer' });
    } finally {
      await context.close();
    }
  });

  it('a company administrator cannot revoke, demote nor re-invite another administrator', async () => {
    const context = await app();
    try {
      const auth = { authorization: `Bearer ${await token('admin-a', 'manager')}` };
      const revoke = await context.app.inject({ method: 'PATCH', url: '/api/users/admin-b/membership', headers: auth, payload: { status: 'revoked' } });
      const demote = await context.app.inject({ method: 'PATCH', url: '/api/users/admin-b/membership', headers: auth, payload: { role: 'viewer' } });
      const reinvite = await context.app.inject({ method: 'POST', url: '/api/users/invitations', headers: auth, payload: invite('viewer', 'admin-b@dz23.com.br') });
      for (const response of [revoke, demote, reinvite]) {
        expect(response.statusCode, response.body).toBe(403);
        expect(response.json()).toMatchObject({ code: 'USER_MEMBER_RANK_PROTECTED' });
      }
    } finally {
      await context.close();
    }
  });

  it('the owner revokes an administrator and changes roles', async () => {
    const context = await app();
    try {
      const auth = { authorization: `Bearer ${await token('owner-1', 'tenant_owner')}` };
      const revoke = await context.app.inject({ method: 'PATCH', url: '/api/users/admin-b/membership', headers: auth, payload: { status: 'revoked' } });
      expect(revoke.statusCode, revoke.body).toBe(200);
      expect(revoke.json().data).toMatchObject({ membershipRole: 'company_admin', membershipStatus: 'revoked' });
      const promote = await context.app.inject({ method: 'PATCH', url: '/api/users/operator-1/membership', headers: auth, payload: { role: 'company_admin' } });
      expect(promote.statusCode, promote.body).toBe(200);
      const inviteAdmin = await context.app.inject({ method: 'POST', url: '/api/users/invitations', headers: auth, payload: invite('company_admin') });
      expect(inviteAdmin.statusCode, inviteAdmin.body).toBe(200);
    } finally {
      await context.close();
    }
  });

  it('the last active administrator cannot be revoked or demoted (409)', async () => {
    // Sem dono na empresa e com um só administrador: o suporte (platform_owner) não remove o último.
    const onlyOneAdmin = {
      tenantMemberships: [tenant('admin-a', 'operator'), tenant('operator-1', 'operator'), tenant('platform_owner-1', 'platform_owner')],
      companyMemberships: [company('admin-a', 'company_admin'), company('operator-1', 'operator'), company('platform_owner-1', 'platform_owner')],
    } as InMemoryMembershipRepositoryData;
    const context = await app(onlyOneAdmin);
    try {
      const auth = { authorization: `Bearer ${await token('platform_owner-1', 'platform_owner', true)}` };
      const revoke = await context.app.inject({ method: 'PATCH', url: '/api/users/admin-a/membership', headers: auth, payload: { status: 'revoked' } });
      const demote = await context.app.inject({ method: 'PATCH', url: '/api/users/admin-a/membership', headers: auth, payload: { role: 'operator' } });
      for (const response of [revoke, demote]) {
        expect(response.statusCode, response.body).toBe(409);
        expect(response.json()).toMatchObject({ code: 'USER_LAST_ADMIN_REQUIRED' });
      }
      const promote = await context.app.inject({ method: 'PATCH', url: '/api/users/operator-1/membership', headers: auth, payload: { role: 'company_admin' } });
      expect(promote.statusCode, promote.body).toBe(200);
      const nowAllowed = await context.app.inject({ method: 'PATCH', url: '/api/users/admin-a/membership', headers: auth, payload: { status: 'revoked' } });
      expect(nowAllowed.statusCode, nowAllowed.body).toBe(200);
    } finally {
      await context.close();
    }
  });
});

// PEND-331: o papel Contador dá o perfil que registra a decisão fiscal da empresa.
describe('PEND-331: só o dono dá ou tira o papel Contador pela equipe', () => {
  const data = {
    tenantMemberships: [...membershipFallbackData.tenantMemberships!, tenant('ex-owner', 'accountant')],
    companyMemberships: [...membershipFallbackData.companyMemberships!, company('ex-owner', 'accountant')],
  } as InMemoryMembershipRepositoryData;

  it('administrador: convite, troca e reconvite recusados; bloquear a pessoa continua com ele; devolver o acesso é com o dono', async () => {
    const context = await app(data);
    try {
      const headers = { authorization: `Bearer ${await token('admin-a', 'manager')}` };
      const patch = (id: string, payload: object) => context.app.inject({ method: 'PATCH', url: `/api/users/${id}/membership`, headers, payload });
      const post = (payload: object) => context.app.inject({ method: 'POST', url: '/api/users/invitations', headers, payload });
      for (const response of [await post(invite('accountant')), await patch('operator-1', { role: 'accountant' }), await patch('ex-owner', { role: 'operator' }),
        await post(invite('operator', 'ex-owner@dz23.com.br'))]) {
        expect([response.statusCode, response.json().code], response.body).toEqual([403, 'USER_ACCOUNTANT_OWNER_REQUIRED']);
      }
      const read = async (id: string) => (await context.app.inject({ method: 'GET', url: `/api/users/${id}`, headers })).json().data;
      expect(await read('ex-owner')).toMatchObject({ membershipRole: 'accountant', membershipStatus: 'active' });
      expect(await read('operator-1')).toMatchObject({ membershipRole: 'operator' });
      expect((await patch('ex-owner', { status: 'disabled' })).statusCode).toBe(200);
      for (const response of [await patch('ex-owner', { status: 'active' }), await patch('ex-owner', { status: 'active', role: 'accountant' }), await patch('ex-owner', { status: 'invited' }), await post(invite('operator', 'ex-owner@dz23.com.br'))]) {
        expect([response.statusCode, response.json().code], response.body).toEqual([403, 'USER_ACCOUNTANT_OWNER_REQUIRED']);
      }
      expect(await read('ex-owner')).toMatchObject({ membershipRole: 'accountant', membershipStatus: 'disabled' });
      const owner = { authorization: `Bearer ${await token('owner-1', 'tenant_owner')}` };
      expect((await context.app.inject({ method: 'PATCH', url: '/api/users/ex-owner/membership', headers: owner, payload: { status: 'active' } })).statusCode).toBe(200);
      expect(await read('ex-owner'), 'quem já tem não perde').toMatchObject({ membershipRole: 'accountant', membershipStatus: 'active' });
    } finally {
      await context.close();
    }
  });

  it('dono: convida, dá e tira', async () => {
    const context = await app(data);
    try {
      const headers = { authorization: `Bearer ${await token('owner-1', 'tenant_owner')}` };
      expect((await context.app.inject({ method: 'POST', url: '/api/users/invitations', headers, payload: invite('accountant') })).statusCode).toBe(200);
      for (const [id, role] of [['operator-1', 'accountant'], ['ex-owner', 'operator']] as const) {
        const response = await context.app.inject({ method: 'PATCH', url: `/api/users/${id}/membership`, headers, payload: { role } });
        expect([response.statusCode, response.json().data?.membershipRole], response.body).toEqual([200, role]);
      }
    } finally {
      await context.close();
    }
  });
});

describe('F0-G2 itens 4 e 5: último administrador', () => {
  const suspendedTenant = (actorId: string, role: string) => ({ ...tenant(actorId, role), status: 'suspended' });

  it('item 4: admin com vínculo de inquilino inativo/suspenso (ou sem vínculo) não conta como outro admin ativo', () => {
    const members = [company('admin-a', 'company_admin'), company('admin-b', 'company_admin'), company('owner-x', 'manager'), company('ghost', 'company_admin')];
    expect(countOtherActiveAdmins({ targetActorId: 'admin-a', members, tenantMemberships: [tenant('admin-b', 'operator')] })).toBe(1);
    for (const status of ['suspended', 'revoked', 'disabled', 'invited']) {
      expect(countOtherActiveAdmins({ targetActorId: 'admin-a', members, tenantMemberships: [{ ...tenant('admin-b', 'operator'), status }] })).toBe(0);
    }
    // dono do inquilino ativo conta mesmo com papel de empresa comum; suspenso no inquilino, não.
    expect(countOtherActiveAdmins({ targetActorId: 'admin-a', members, tenantMemberships: [tenant('owner-x', 'tenant_owner')] })).toBe(1);
    expect(countOtherActiveAdmins({ targetActorId: 'admin-a', members, tenantMemberships: [suspendedTenant('owner-x', 'tenant_owner')] })).toBe(0);
    // papel de plataforma no inquilino não vira admin da empresa.
    expect(countOtherActiveAdmins({ targetActorId: 'admin-a', members: [company('p', 'company_admin')], tenantMemberships: [tenant('p', 'platform_owner')] })).toBe(0);
  });

  it('item 4 pela rota: o outro admin está suspenso no inquilino, então o último ativo não sai (409)', async () => {
    const data = {
      tenantMemberships: [tenant('admin-a', 'operator'), suspendedTenant('admin-b', 'operator'), tenant('platform_owner-1', 'platform_owner')],
      companyMemberships: [company('admin-a', 'company_admin'), company('admin-b', 'company_admin'), company('platform_owner-1', 'platform_owner')],
    } as InMemoryMembershipRepositoryData;
    const context = await app(data);
    try {
      const auth = { authorization: `Bearer ${await token('platform_owner-1', 'platform_owner', true)}` };
      const revoke = await context.app.inject({ method: 'PATCH', url: '/api/users/admin-a/membership', headers: auth, payload: { status: 'revoked' } });
      expect(revoke.statusCode, revoke.body).toBe(409);
      expect(revoke.json()).toMatchObject({ code: 'USER_LAST_ADMIN_REQUIRED' });
    } finally {
      await context.close();
    }
  });

  it('item 5: duas remoções simultâneas dos dois últimos admins: só uma passa, a outra 409', async () => {
    const data = {
      tenantMemberships: [tenant('admin-a', 'operator'), tenant('admin-b', 'operator'), tenant('platform_owner-1', 'platform_owner')],
      companyMemberships: [company('admin-a', 'company_admin'), company('admin-b', 'company_admin'), company('platform_owner-1', 'platform_owner')],
    } as InMemoryMembershipRepositoryData;
    const context = await app(data);
    try {
      const auth = { authorization: `Bearer ${await token('platform_owner-1', 'platform_owner', true)}` };
      const [first, second] = await Promise.all([
        context.app.inject({ method: 'PATCH', url: '/api/users/admin-a/membership', headers: auth, payload: { status: 'revoked' } }),
        context.app.inject({ method: 'PATCH', url: '/api/users/admin-b/membership', headers: auth, payload: { role: 'operator' } }),
      ]);
      expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
      const loser = first.statusCode === 409 ? first : second;
      expect(loser.json()).toMatchObject({ code: 'USER_LAST_ADMIN_REQUIRED' });
      const members = await context.app.inject({ method: 'GET', url: '/api/users/admin-a', headers: auth });
      const other = await context.app.inject({ method: 'GET', url: '/api/users/admin-b', headers: auth });
      const stillAdmin = [members.json().data, other.json().data]
        .filter((user: { membershipRole: string; membershipStatus: string }) => user.membershipRole === 'company_admin' && user.membershipStatus === 'active');
      expect(stillAdmin).toHaveLength(1);
    } finally {
      await context.close();
    }
  });

  it('item (a): papel de inquilino do alvo só vale com vínculo de inquilino ativo (mesmo critério do item 4)', async () => {
    // ex-dono com vínculo de inquilino SUSPENSO e papel de empresa comum: vale o papel da empresa.
    const data = {
      tenantMemberships: [tenant('admin-a', 'operator'), suspendedTenant('ex-owner', 'tenant_owner'), tenant('owner-1', 'tenant_owner')],
      companyMemberships: [company('admin-a', 'company_admin'), company('ex-owner', 'operator'), company('owner-1', 'manager')],
    } as InMemoryMembershipRepositoryData;
    const context = await app(data);
    try {
      const auth = { authorization: `Bearer ${await token('admin-a', 'manager')}` };
      const demote = await context.app.inject({ method: 'PATCH', url: '/api/users/ex-owner/membership', headers: auth, payload: { role: 'viewer' } });
      expect(demote.statusCode, demote.body).toBe(200);
      expect(demote.json().data).toMatchObject({ membershipRole: 'viewer' });
      // O reconvite segue o mesmo critério.
      const reinvite = await context.app.inject({ method: 'POST', url: '/api/users/invitations', headers: auth, payload: invite('operator', 'ex-owner@dz23.com.br') });
      // F1-FIX9 item 7: o status certo (não só "não 403") e o convite criado de fato.
      expect(reinvite.statusCode, reinvite.body).toBe(200);
      expect(reinvite.json().data).toMatchObject({ user: { id: 'ex-owner' }, invitation: { status: 'active' } });
    } finally {
      await context.close();
    }
  });
});

// F1-FIX4 item 5: 'sales' (Vendedor) e 'financial' (Financeiro) existem no RBAC desde a FIX3 e agora
// entram no convite (e na troca de papel), com a mesma hierarquia: só dono/administrador convida e
// nunca acima do próprio papel. O perfil de acesso do convidado é o preset do papel (sem perfil
// gravado no vínculo): sales → "Vendedor", financial → "Financeiro".
describe('F1-FIX4 item 5: convite com papéis sales e financial', () => {
  it('o administrador convida Vendedor e Financeiro; o perfil efetivo é o preset do papel', async () => {
    const context = await app();
    try {
      const auth = { authorization: `Bearer ${await token('admin-a', 'manager')}` };
      for (const [role, preset] of [['sales', 'Vendedor'], ['financial', 'Financeiro']] as const) {
        const response = await context.app.inject({ method: 'POST', url: '/api/users/invitations', headers: auth, payload: invite(role, `convite-${role}@example.com`) });
        expect(response.statusCode, response.body).toBe(200);
        const user = response.json().data.user as { id: string; membershipRole: string; membershipStatus: string };
        expect(user).toMatchObject({ membershipRole: role, membershipStatus: 'invited' });
        const effective = await context.app.access.effectiveFor('tenant_1', 'company-1', user.id, { activeTenantRole: role, companyRole: role });
        expect(effective, role).toMatchObject({ profileName: preset, isOwner: false });
      }
    } finally {
      await context.close();
    }
  });

  it('hierarquia: quem não gerencia membros não convida Vendedor/Financeiro (403); a troca de papel também aceita', async () => {
    const context = await app();
    try {
      const operator = { authorization: `Bearer ${await token('operator-1', 'operator')}` };
      for (const role of ['sales', 'financial']) {
        const response = await context.app.inject({ method: 'POST', url: '/api/users/invitations', headers: operator, payload: invite(role, `op-${role}@example.com`) });
        expect(response.statusCode, response.body).toBe(403);
        expect(response.json()).toMatchObject({ code: 'USER_MANAGEMENT_FORBIDDEN' });
      }
      expect(canAssignRole('company_admin', 'sales').allowed).toBe(true);
      expect(canAssignRole('company_admin', 'financial').allowed).toBe(true);
      const owner = { authorization: `Bearer ${await token('owner-1', 'tenant_owner')}` };
      const patch = await context.app.inject({ method: 'PATCH', url: '/api/users/operator-1/membership', headers: owner, payload: { role: 'financial' } });
      expect(patch.statusCode, patch.body).toBe(200);
      expect(patch.json().data).toMatchObject({ membershipRole: 'financial' });
    } finally {
      await context.close();
    }
  });
});
