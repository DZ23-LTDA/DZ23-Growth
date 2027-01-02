import { FALLBACK_PRESET_KEY, PRESET_PROFILES, presetKeyForMembershipRole, TENANT_ROLE_PRESETS } from './presets.js';

import type { FastifyRequest } from 'fastify';
import type { MembershipContext } from '../membership/index.js';
import type { AccessRepository, StoredAccessProfile } from './access.repository.js';
import type { EffectiveAccess, PresetProfileKey } from './access.types.js';

/**
 * Acesso efetivo de um usuário numa empresa (F1-C3). Ordem, igual à da migração C1 e do D2:
 *   1. papel ATIVO de dono/administrador do inquilino vale em toda empresa (perfil pronto
 *      "dono"/"administrador"; o vínculo da empresa não o rebaixa);
 *   2. senão, o perfil gravado no vínculo ativo com a empresa (company_memberships.access_profile_id);
 *   3. sem perfil gravado, o perfil pronto do papel da empresa (presetKeyForMembershipRole);
 *      papel desconhecido cai em "somente leitura" (falha fechada).
 * Quando a empresa não tem o preset gravado, vale o preset do código (`presets.ts`) com id
 * `preset:<chave>`. `isOwner` só para o perfil pronto "dono".
 */
export type MemberRoles = { activeTenantRole: string | null; companyRole: string | null };

export class AccessContextError extends Error {
  readonly statusCode = 403;
  readonly code = 'ACCESS_CONTEXT_REQUIRED';

  constructor() {
    super('Escolha uma empresa para continuar. Sem empresa na sessão, o acesso fica bloqueado.');
    this.name = 'AccessContextError';
  }
}

/** O perfil não pôde ser lido: não é recusa nem libera, é para tentar de novo. */
export class AccessCheckUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = 'AUTH_TEMPORARILY_UNAVAILABLE';
  readonly expose = true;
  readonly responseHeaders = { 'Retry-After': '30' };

  constructor(cause: unknown) {
    super('Não foi possível conferir o seu acesso agora. Tente de novo em instantes.', { cause });
    this.name = 'AccessCheckUnavailableError';
  }
}

export class AccessService {
  /** Cache por requisição: o perfil é lido uma vez, mesmo com várias checagens. */
  private readonly perRequest = new WeakMap<object, Promise<EffectiveAccess>>();

  constructor(readonly repository: AccessRepository) {}

  async effectiveFor(tenantId: string, companyId: string, userId: string, roles: MemberRoles = { activeTenantRole: null, companyRole: null }): Promise<EffectiveAccess> {
    const scope = { tenantId, companyId };
    const tenantRole = roles.activeTenantRole;
    if (tenantRole && Object.hasOwn(TENANT_ROLE_PRESETS, tenantRole)) {
      return this.preset(scope, TENANT_ROLE_PRESETS[tenantRole]!);
    }
    const stored = await this.repository.findMemberProfile(scope, userId);
    if (stored) return fromStored(stored);
    return this.preset(scope, roles.companyRole ? presetKeyForMembershipRole(null, roles.companyRole) : FALLBACK_PRESET_KEY);
  }

  /** PEND-331: a pessoa é Contador pelo papel na empresa ou pelo perfil guardado, mesmo com o acesso fechado? */
  async holdsAccountant(tenantId: string, companyId: string, userId: string, companyRole: string): Promise<boolean> {
    if (presetKeyForMembershipRole(null, companyRole) === 'contador') return true;
    const stored = await this.repository.findMemberProfile({ tenantId, companyId }, userId, { closedToo: true });
    return stored !== null && stored.isSystem && stored.presetKey === 'contador';
  }

  /** Acesso do autor da requisição na empresa da sessão; sem empresa na sessão, nega (403). */
  forRequest(request: FastifyRequest): Promise<EffectiveAccess> {
    const cached = this.perRequest.get(request);
    if (cached) return cached;
    const membership = request.membershipContext;
    const actorId = request.actor?.id;
    if (!request.authenticated || !actorId || !membership?.companyId || !membership.tenantId) {
      return Promise.reject(new AccessContextError());
    }
    const pending = this.effectiveFor(membership.tenantId, membership.companyId, actorId, rolesFromMembership(membership))
      .catch((error: unknown) => { throw new AccessCheckUnavailableError(error); });
    this.perRequest.set(request, pending);
    pending.catch(() => this.perRequest.delete(request));
    return pending;
  }

  private async preset(scope: { tenantId: string; companyId: string }, key: PresetProfileKey): Promise<EffectiveAccess> {
    const stored = await this.repository.findPresetProfile(scope, key);
    if (stored) return fromStored(stored);
    const preset = PRESET_PROFILES[key];
    return {
      profileId: `preset:${key}`,
      profileName: preset.name,
      isOwner: preset.isOwner,
      ...(key === 'contador' ? { isAccountant: true as const } : {}),
      grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
      scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    };
  }
}

/** Papéis que contam: inquilino só com vínculo ATIVO; empresa só com vínculo ativo. */
export function rolesFromMembership(membership: MembershipContext): MemberRoles {
  const tenantActive = membership.tenantMembership?.status === 'active';
  const companyMembership = membership.companyMembership;
  const companyActive = companyMembership ? companyMembership.status === 'active' : membership.status === 'active';
  return {
    activeTenantRole: tenantActive ? membership.tenantRole : null,
    companyRole: companyActive ? membership.companyRole ?? null : null,
  };
}

function fromStored(profile: StoredAccessProfile): EffectiveAccess {
  return {
    profileId: profile.id,
    profileName: profile.name,
    isOwner: profile.isSystem && profile.presetKey === 'dono',
    ...(profile.isSystem && profile.presetKey === 'contador' ? { isAccountant: true as const } : {}),
    grants: profile.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: {
      bankAccountIds: profile.scopes.bankAccountIds === 'all' ? 'all' : [...profile.scopes.bankAccountIds],
      costCenterIds: profile.scopes.costCenterIds === 'all' ? 'all' : [...profile.scopes.costCenterIds],
    },
  };
}
