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
 * - Quem saiu da empresa perde a autorização na primeira chamada, como na troca e na renovação (R-F7-36). Empresa ou conta encerrada
 *   também; suspensa só bloqueia, e o mesmo token volta a valer com ela (R-F7-60).
 * - Conexão pausada (F7-K2) não faz nada, nem ler, e volta a valer ao ser retomada. Lida a cada chamada, em toda instância.
 * - Não conseguir ler é negar: 503, sem tocar na autorização.
 */
import { PUBLIC_SCOPES } from '../../../shared/src/public-scopes.js';
import { ACCESS_ACTIONS, ACCESS_RESOURCES } from '../access-control/access.types.js';
import { rolesFromMembership } from '../access-control/access.service.js';
import { DefaultAuthContextProvider } from '../security/auth-context/default-auth-context.provider.js';
import { createTenantContext } from '../tenant/index.js';
import { applyDenial } from './oauth.service.js';

import type { PublicScope } from '../../../shared/src/public-scopes.js';
import type { AccessService } from '../access-control/access.service.js';
import type { AccessAction, AccessGrant, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { MembershipContext, MembershipService } from '../membership/index.js';
import type { AuthContext, AuthenticatedActor } from '../security/index.js';
import type { UserContext, UsersService } from '../users/index.js';
import type { OAuthRepository } from './oauth.repository.js';
import type { OAuthService } from './oauth.service.js';
import type { OAuthDenial } from './scope-situation.js';
import type { OAuthIntrospection } from './types.js';

export type DelegatedDenialCode = 'OAUTH_TOKEN_REQUIRED' | 'OAUTH_TOKEN_INVALID' | 'OAUTH_TOKEN_NOT_ACCEPTED' | 'OAUTH_INSUFFICIENT_SCOPE' | 'OAUTH_RECORD_NOT_FOUND' | 'OAUTH_CONNECTION_PAUSED' | 'OAUTH_ACCESS_UNAVAILABLE';

const DENIALS: Readonly<Record<DelegatedDenialCode, readonly [status: number, message: string]>> = {
  OAUTH_TOKEN_REQUIRED: [401, 'Esta rota precisa do acesso de um aplicativo autorizado.'],
  OAUTH_TOKEN_INVALID: [401, 'O acesso deste aplicativo não vale mais. Autorize o aplicativo de novo.'],
  OAUTH_TOKEN_NOT_ACCEPTED: [401, 'O acesso de aplicativo não serve nesta rota.'],
  OAUTH_INSUFFICIENT_SCOPE: [403, 'O aplicativo não recebeu esta permissão. Autorize de novo marcando a permissão que falta.'],
  OAUTH_RECORD_NOT_FOUND: [404, 'Registro não encontrado.'],
  // Não é 401: com ele o aplicativo jogaria fora um token que volta a valer quando a pessoa retomar.
  OAUTH_CONNECTION_PAUSED: [403, 'Esta conexão está pausada no DZ23. Quem a pausou pode retomar por lá.'],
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

/** Quem responde pela credencial: a pessoa do token OAuth ou quem criou a chave de API. */
export interface PersonBehindCredential {
  tenantId: string;
  companyId: string;
  userId: string;
  scopes: readonly PublicScope[];
  expiresAt: Date;
  /** A autorização ou a chave: é por ela que se sabe se a conexão está pausada. */
  connectionId: string;
}

export type PersonNow = Pick<DelegatedPrincipal, 'access' | 'personIsOwner' | 'actor' | 'authContext' | 'membershipContext' | 'userContext'>;

/** `pausada` = a conexão está pausada; `sem_vinculo` = saiu da empresa; `empresa` = empresa ou conta suspensa ou encerrada; `usuario` = o acesso da pessoa ao DZ23 está desligado. */
export type PersonLookup =
  | { ok: true; person: PersonNow }
  | { ok: false; reason: 'sem_vinculo' | 'usuario' | 'pausada' }
  | { ok: false; reason: 'empresa'; denial: OAuthDenial };

export interface DelegatedPrincipalDependencies {
  oauth: Pick<OAuthService, 'introspect'>;
  repository: Pick<OAuthRepository, 'withFamily' | 'scopeDenial' | 'connectionPaused'>;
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

/**
 * F7-K3: o acesso dentro da rota que o despacho escolheu. O recorte ali é a função, conferida na permissão da conexão, e não o escopo: vale
 * o perfil inteiro da pessoa, como na tela, mas sem `isOwner`. O dono recebe cada recurso por extenso, então rota que só pergunta se é o
 * dono continua respondendo que não.
 */
export function withoutOwner(access: EffectiveAccess): EffectiveAccess {
  if (!access.isOwner) return access;
  return {
    ...access, isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    grants: ACCESS_RESOURCES.map((resource) => ({ resource, actions: [...ACCESS_ACTIONS], ownOnly: false })),
  };
}

/** F7-K3: só o despacho interno (`plugins/delegated-auth.ts`) passa isto. */
export interface DispatchedPerson { companyUnits(scope: { tenantId: string; companyId: string }): Promise<string[]> }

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
      if (error instanceof DelegatedAuthError) throw error;
      throw new DelegatedAuthError('OAUTH_ACCESS_UNAVAILABLE', undefined, { cause: error });
    }
    if (!found) throw new DelegatedAuthError('OAUTH_TOKEN_INVALID');
    return found;
  }

  private async person(token: ActiveToken): Promise<DelegatedPrincipal | null> {
    const found = await this.personNow({ ...token, connectionId: token.grantId });
    if (!found.ok) {
      if (found.reason === 'pausada') throw new DelegatedAuthError('OAUTH_CONNECTION_PAUSED');
      if (found.reason !== 'usuario') await this.deny(token);
      return null;
    }
    return {
      tokenId: token.tokenId, grantId: token.grantId, clientId: token.clientId, scopes: token.scopes, resource: token.resource, expiresAt: token.expiresAt, ...found.person,
    };
  }

  /** Pessoa, vínculo, situação da empresa e perfil lidos AGORA, já recortados. A chave de API (F7-C2) usa a mesma leitura. */
  async personNow(credential: PersonBehindCredential, dispatched?: DispatchedPerson): Promise<PersonLookup> {
    const { tenantId, companyId, userId, scopes } = credential;
    const tenantContext = createTenantContext({
      identity: { tenantId, actorId: userId, companyId }, scope: 'actor', source: 'authenticated_actor', policy: { allowedCompanyIds: [companyId] },
    });
    const [user, membership, denial, paused] = await Promise.all([
      this.deps.users.validateUserActive({ userId, tokenUserId: userId }),
      this.deps.membership.resolveMembership(tenantContext, { actorId: userId, tenantId, companyId }),
      this.deps.repository.scopeDenial(credential),
      this.deps.repository.connectionPaused({ tenantId, companyId }, credential.connectionId),
    ]);
    if (denial) return { ok: false, reason: 'empresa', denial };
    if (!membership.success) return { ok: false, reason: 'sem_vinculo' };
    if (!user.valid) return { ok: false, reason: 'usuario' };
    // Por último: quem saiu da empresa perde a autorização mesmo com ela pausada.
    if (paused) return { ok: false, reason: 'pausada' };

    const [profile, companyUnits] = await Promise.all([
      this.deps.access.effectiveFor(tenantId, companyId, userId, rolesFromMembership({ ...membership.context, companyId, allowedCompanyIds: [companyId] })),
      dispatched?.companyUnits({ tenantId, companyId }),
    ]);
    // Na tela o dono vê todas as unidades por ser o dono; aqui, por elas estarem escritas no vínculo dele.
    const units = dispatched && profile.isOwner ? companyUnits : undefined;
    const membershipContext: MembershipContext = { ...membership.context, companyId, allowedCompanyIds: [companyId], ...(units ? { allowedBusinessUnitIds: units } : {}) };
    const access = dispatched ? withoutOwner(profile) : intersectAccess(profile, scopes);
    const writes = dispatched !== undefined || scopes.some((scope) => { const { access: targets, group } = PUBLIC_SCOPES[scope]; return (group !== undefined && group !== 'consultar') || targets.some(({ actions }) => actions.some((action) => action !== 'view')); });
    const role = writes ? 'operator' as const : 'viewer' as const;
    const now = this.now();
    const authContext = this.contexts.fromClaims({
      userId, tenantId, role, allowedRoles: [role], allowedCompanyIds: [{ tenantId, companyId }], allowedBusinessUnitIds: [...(membershipContext.allowedBusinessUnitIds ?? [])],
      issuedAt: Math.floor(now.getTime() / 1000), expiresAt: Math.ceil(credential.expiresAt.getTime() / 1000),
    }, now, { membershipContext, requireMembership: true });
    return { ok: true, person: { access, personIsOwner: profile.isOwner, actor: this.contexts.toAuthenticatedActor(authContext), authContext, membershipContext, userContext: user.context } };
  }

  /** Confere de novo com a autorização travada: leitura passageira não derruba nem registra nada. */
  private async deny(token: ActiveToken): Promise<void> {
    await this.deps.repository.withFamily(token, token.grantId, async (family) => {
      const denial = await family.denial();
      if (denial) await applyDenial(family, denial, this.now(), `acesso-delegado-${token.tokenId}`, 'acesso_recusado');
    });
  }
}
