/**
 * F7-B3 (REQ-F7-031, 032 e 050; ADR-0011; plano da F7, decisões 8 e 10): quem age quando a chamada traz um token de aplicativo.
 *
 * A cada chamada, sem guardar nada entre uma e outra: token → pessoa → vínculo → perfil, tudo lido AGORA, e
 * acesso = perfil ∩ escopos. O token nunca carrega perfil. Rebaixar a pessoa ou tirá-la da empresa vale na chamada seguinte.
 *
 * - `access.isOwner` é sempre falso: `isOwner` libera tudo em `decideAccess`, e um token não pode liberar tudo. Quem precisa
 *   saber se a pessoa é o dono (só ele vê todas as unidades) usa `personIsOwner`.
 * - O vínculo sai recortado para a empresa do token: a pessoa pode ter outras, o token não.
 * - O papel antigo (RBAC) nunca passa de `operator`, e é `viewer` quando nenhum escopo grava.
 * - Quem saiu da empresa perde a autorização na primeira chamada, como na troca e na renovação (R-F7-36).
 * - Não conseguir ler é negar: 503, sem tocar na autorização.
 */
import { randomUUID } from 'node:crypto';

import { PUBLIC_SCOPES } from '../../../shared/src/public-scopes.js';
import { rolesFromMembership } from '../access-control/access.service.js';
import { DefaultAuthContextProvider } from '../security/auth-context/default-auth-context.provider.js';
import { createTenantContext } from '../tenant/index.js';

import type { PublicScope } from '../../../shared/src/public-scopes.js';
import type { AccessService } from '../access-control/access.service.js';
import type { AccessAction, AccessGrant, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { MembershipContext, MembershipService } from '../membership/index.js';
import type { AuthContext, AuthenticatedActor } from '../security/index.js';
import type { UserContext, UsersService } from '../users/index.js';
import type { OAuthRepository } from './oauth.repository.js';
import type { OAuthService } from './oauth.service.js';
import type { OAuthIntrospection } from './types.js';

export type DelegatedDenialCode = 'OAUTH_TOKEN_REQUIRED' | 'OAUTH_TOKEN_INVALID' | 'OAUTH_TOKEN_NOT_ACCEPTED' | 'OAUTH_INSUFFICIENT_SCOPE' | 'OAUTH_RECORD_NOT_FOUND' | 'OAUTH_ACCESS_UNAVAILABLE';

const DENIALS: Readonly<Record<DelegatedDenialCode, readonly [status: number, message: string]>> = {
  OAUTH_TOKEN_REQUIRED: [401, 'Esta rota precisa do acesso de um aplicativo autorizado.'],
  OAUTH_TOKEN_INVALID: [401, 'O acesso deste aplicativo não vale mais. Autorize o aplicativo de novo.'],
  OAUTH_TOKEN_NOT_ACCEPTED: [401, 'O acesso de aplicativo não serve nesta rota.'],
  OAUTH_INSUFFICIENT_SCOPE: [403, 'O aplicativo não recebeu esta permissão. Autorize de novo marcando a permissão que falta.'],
  OAUTH_RECORD_NOT_FOUND: [404, 'Registro não encontrado.'],
  OAUTH_ACCESS_UNAVAILABLE: [503, 'Não foi possível conferir o acesso agora. Tente de novo em instantes.'],
};

/** Recusa do acesso delegado. A mensagem é fixa: nunca leva token, pessoa nem o motivo exato. */
export class DelegatedAuthError extends Error {
  readonly statusCode: number;
  readonly expose = true;

  constructor(readonly code: DelegatedDenialCode, readonly requiredScope?: PublicScope, options?: ErrorOptions) {
    super(DENIALS[code][1], options);
    this.name = 'DelegatedAuthError';
    this.statusCode = DENIALS[code][0];
  }
}

export interface DelegatedPrincipal {
  tokenId: string;
  grantId: string;
  clientId: string;
  scopes: readonly PublicScope[];
  resource: string;
  expiresAt: Date;
  /** Perfil da pessoa ∩ escopos. É o que `app.access.forRequest` devolve nesta chamada. */
  access: EffectiveAccess;
  /** A pessoa é o dono? Só para decidir unidades; nunca dá acesso. */
  personIsOwner: boolean;
  actor: AuthenticatedActor;
  authContext: AuthContext;
  membershipContext: MembershipContext;
  userContext: UserContext;
}

export interface DelegatedPrincipalDependencies {
  oauth: Pick<OAuthService, 'introspect'>;
  repository: Pick<OAuthRepository, 'withFamily' | 'scopeActive'>;
  users: Pick<UsersService, 'validateUserActive'>;
  membership: Pick<MembershipService, 'resolveMembership'>;
  access: Pick<AccessService, 'effectiveFor'>;
  now?: () => Date;
}

type ActiveToken = Extract<OAuthIntrospection, { active: true }>;

/** Ações que os escopos deixam, por recurso. */
function ceiling(scopes: readonly PublicScope[]): Map<AccessResource, Set<AccessAction>> {
  const allowed = new Map<AccessResource, Set<AccessAction>>();
  for (const scope of scopes) for (const { resource, actions } of PUBLIC_SCOPES[scope].access) {
    const known = allowed.get(resource) ?? new Set<AccessAction>();
    for (const action of actions) known.add(action);
    allowed.set(resource, known);
  }
  return allowed;
}

/** Perfil ∩ escopos. "Só os seus" e os escopos de conta e centro de custo da pessoa continuam valendo. */
export function intersectAccess(access: EffectiveAccess, scopes: readonly PublicScope[]): EffectiveAccess {
  const allowed = ceiling(scopes);
  const grants: AccessGrant[] = access.isOwner
    ? [...allowed].map(([resource, actions]) => ({ resource, actions: [...actions], ownOnly: false }))
    : access.grants
      .map((grant) => ({ ...grant, actions: grant.actions.filter((action) => allowed.get(grant.resource)?.has(action) === true) }))
      .filter((grant) => grant.actions.length > 0);
  return {
    profileId: access.profileId, profileName: access.profileName, isOwner: false, grants,
    // O dono não tem escopo de conta: `decideAccess` nem olha. Sem `isOwner`, é preciso dizer "todas".
    scopes: access.isOwner ? { bankAccountIds: 'all', costCenterIds: 'all' } : access.scopes,
  };
}

export class DelegatedPrincipalService {
  private readonly now: () => Date;
  private readonly contexts = new DefaultAuthContextProvider();

  constructor(private readonly deps: DelegatedPrincipalDependencies) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Quem é o token neste recurso, agora. Lança `DelegatedAuthError` 401 (não vale) ou 503 (não deu para conferir). */
  async resolve(token: string, resource: string): Promise<DelegatedPrincipal> {
    let found: DelegatedPrincipal | null;
    try {
      const active = await this.deps.oauth.introspect(token, resource);
      found = active.active ? await this.person(active) : null;
    } catch (error) {
      throw new DelegatedAuthError('OAUTH_ACCESS_UNAVAILABLE', undefined, { cause: error });
    }
    if (!found) throw new DelegatedAuthError('OAUTH_TOKEN_INVALID');
    return found;
  }

  private async person(token: ActiveToken): Promise<DelegatedPrincipal | null> {
    const { tenantId, companyId, userId } = token;
    const tenantContext = createTenantContext({
      identity: { tenantId, actorId: userId, companyId }, scope: 'actor', source: 'authenticated_actor', policy: { allowedCompanyIds: [companyId] },
    });
    const [user, membership, scopeInUse] = await Promise.all([
      this.deps.users.validateUserActive({ userId, tokenUserId: userId }),
      this.deps.membership.resolveMembership(tenantContext, { actorId: userId, tenantId, companyId }),
      this.deps.repository.scopeActive(token),
    ]);
    if (!membership.success || !scopeInUse) {
      await this.dropAbsent(token);
      return null;
    }
    if (!user.valid) return null;

    const membershipContext: MembershipContext = { ...membership.context, companyId, allowedCompanyIds: [companyId] };
    const profile = await this.deps.access.effectiveFor(tenantId, companyId, userId, rolesFromMembership(membershipContext));
    const access = intersectAccess(profile, token.scopes);
    const writes = token.scopes.some((scope) => PUBLIC_SCOPES[scope].access.some(({ actions }) => actions.some((action) => action !== 'view')));
    const role = writes ? 'operator' as const : 'viewer' as const;
    const now = this.now();
    const authContext = this.contexts.fromClaims({
      userId, tenantId, role, allowedRoles: [role], allowedCompanyIds: [{ tenantId, companyId }], allowedBusinessUnitIds: [...(membershipContext.allowedBusinessUnitIds ?? [])],
      issuedAt: Math.floor(now.getTime() / 1000), expiresAt: Math.ceil(token.expiresAt.getTime() / 1000),
    }, now, { membershipContext, requireMembership: true });
    return {
      tokenId: token.tokenId, grantId: token.grantId, clientId: token.clientId, scopes: token.scopes, resource: token.resource, expiresAt: token.expiresAt,
      access, personIsOwner: profile.isOwner, actor: this.contexts.toAuthenticatedActor(authContext), authContext, membershipContext, userContext: user.context,
    };
  }

  /** Confere de novo com a autorização travada: só derruba se a pessoa saiu mesmo, ou se a conta ou a empresa foi suspensa. */
  private async dropAbsent(token: ActiveToken): Promise<void> {
    await this.deps.repository.withFamily(token, token.grantId, async (family) => {
      if (family.grant.revokedAt || await family.personActive()) return;
      const at = this.now();
      await family.revoke(at, 'pessoa_sem_acesso');
      await family.audit({
        id: randomUUID(), tenantId: token.tenantId, companyId: token.companyId, action: 'familia_revogada', outcome: 'sucesso', reasonCode: 'pessoa_sem_acesso',
        grantId: token.grantId, clientId: token.clientId, userId: token.userId, requestId: `acesso-delegado-${token.tokenId}`, occurredAt: at,
      });
    });
  }
}
