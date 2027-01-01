import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';

import { PRESET_PROFILES } from '../../api/src/access-control/presets.js';
import { confirmedToken, needsIdentityConfirmation } from './identity-confirmation.js';

import type { FastifyInstance } from 'fastify';
import type { AccessAction, AccessResource, EffectiveAccess, PresetProfileKey } from '../../api/src/access-control/access.types.js';
import type { JwtClaimsPayload } from '../../api/src/security/index.js';

/**
 * F1-FIX14: membros de teste com os 7 perfis prontos (o mesmo arranjo do teste da F1-FIX13), para
 * as matrizes "rota × perfil" sem banco. O papel da empresa decide o perfil pronto (sem perfil
 * gravado no vínculo, vale `presetKeyForMembershipRole`).
 */
export const ACCESS_TEST_TENANT = 'tenant_1';
export const ACCESS_TEST_COMPANY = 'company-1';

export const ACCESS_TEST_MEMBERS = {
  'dono-1': { role: 'company_owner', preset: 'dono' },
  'admin-1': { role: 'manager', preset: 'administrador' },
  'financeiro-1': { role: 'financial', preset: 'financeiro' },
  'contador-1': { role: 'accountant', preset: 'contador' },
  'vendedor-1': { role: 'sales', preset: 'vendedor' },
  'atendente-1': { role: 'operator', preset: 'atendente' },
  'leitura-1': { role: 'viewer', preset: 'somente_leitura' },
} as const satisfies Record<string, { role: string; preset: PresetProfileKey }>;

export type AccessTestMember = keyof typeof ACCESS_TEST_MEMBERS;
export const ACCESS_TEST_MEMBER_IDS = Object.keys(ACCESS_TEST_MEMBERS) as AccessTestMember[];

/** O perfil pronto do membro permite a ação no recurso? */
export function presetAllows(member: AccessTestMember, resource: AccessResource, action: AccessAction): boolean {
  const preset = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return preset.isOwner || preset.grants.some((grant) => grant.resource === resource && grant.actions.includes(action));
}

/** Dados de membros para `buildTestApp` (sem banco). */
export function accessTestMemberData() {
  return {
    usersFallbackData: {
      users: ACCESS_TEST_MEMBER_IDS.map((id) => ({
        id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id },
        createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z',
      })),
    },
    membershipFallbackData: {
      tenantMemberships: ACCESS_TEST_MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, role: 'operator', status: 'active' as const })),
      companyMemberships: ACCESS_TEST_MEMBER_IDS.map((id) => ({
        actorId: id, tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, role: ACCESS_TEST_MEMBERS[id].role, status: 'active' as const,
      })),
    },
  };
}

export async function accessTestToken(actorId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = {
    tenantId: ACCESS_TEST_TENANT, role: 'manager', allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: ACCESS_TEST_COMPANY, tenantId: ACCESS_TEST_TENANT }],
  };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** Nas rotas de chave de integração e de certificado, a pessoa já chega com a identidade confirmada. */
export async function sendAs(app: FastifyInstance, actor: string, route: { method: HttpMethod; url: string; payload?: unknown }) {
  const token = await accessTestToken(actor);
  const authorization = `Bearer ${needsIdentityConfirmation(route.method, route.url) ? await confirmedToken(app, token) : token}`;
  return app.inject({
    method: route.method,
    url: route.url,
    headers: { authorization, 'idempotency-key': `fix14-${randomUUID()}` },
    ...(route.payload === undefined ? {} : { payload: route.payload as Record<string, unknown> }),
  });
}

export function errorCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string } | null; code?: string };
    return parsed.error?.code ?? parsed.code;
  } catch {
    return undefined;
  }
}

/** Chegou ao serviço (só quem passa pelo perfil chega): 409 conhecido, nunca 500. */
export function reachedService(): Error {
  return Object.assign(new Error('Chegou ao serviço.'), { statusCode: 409, code: 'TEST_REACHED_SERVICE' });
}

/** Perfil sem nenhuma concessão (nem dono): toda rota que decide pelo perfil tem de negar. */
export const EMPTY_ACCESS: EffectiveAccess = Object.freeze({
  profileId: 'test:vazio',
  profileName: 'Vazio',
  isOwner: false,
  grants: [],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
}) as EffectiveAccess;
