import { effectiveMembershipRole } from '../../membership/context/effective-role.js';
import { membershipRoleToActorRole } from '../../security/rbac/membership-actor-role.js';
import { hashSessionToken } from './sessions.service.js';

import type { MembershipContext, MembershipResolutionResult } from '../../membership/index.js';
import type { ActorRole } from '../../security/rbac/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { TokenIssuer, TokenPair } from '../tokens/index.js';
import type { AuthSession, SwitchSessionInput, SwitchSessionIssuer, SwitchSessionResult } from './session.types.js';

/**
 * F1-E1: troca de empresa feita no servidor.
 *
 * O vínculo é procurado em todos os inquilinos do usuário, mas só vale com vínculo ATIVO no
 * inquilino E na empresa (a mesma regra do login, pelo mesmo resolvedor de membership). Quem não
 * tem vínculo recebe sempre COMPANY_NOT_ALLOWED, sem saber se a empresa existe ou está suspensa:
 * o status da empresa só é olhado depois que o vínculo foi provado.
 */
export const SESSION_COMPANY_SWITCH_REASON = 'SESSION_COMPANY_SWITCH';

export type CompanySwitchRefusal = 'COMPANY_NOT_ALLOWED' | 'COMPANY_SUSPENDED';

export type CompanySwitchCompany = {
  id: string;
  tenantId: string;
  status: string;
};

export type CompanySwitchPorts = {
  /** Inquilinos em que o usuário tem vínculo ativo (no Postgres: list_login_tenants). */
  listUserTenantIds(userId: string): Promise<string[]>;
  resolveMembership(input: { actorId: string; tenantId: string; companyId: string }): Promise<MembershipResolutionResult>;
  getCompany(tenantId: string, companyId: string): Promise<CompanySwitchCompany | undefined>;
};

export type CompanySwitchTarget =
  | { ok: true; tenantId: string; companyId: string; membership: MembershipContext }
  | { ok: false; code: CompanySwitchRefusal };

export async function resolveCompanySwitchTarget(
  ports: CompanySwitchPorts,
  input: { userId: string; companyId: string },
): Promise<CompanySwitchTarget> {
  const tenantIds = [...new Set(await ports.listUserTenantIds(input.userId))];

  for (const tenantId of tenantIds) {
    const resolution = await ports.resolveMembership({ actorId: input.userId, tenantId, companyId: input.companyId });
    if (!resolution.success) continue;
    const membership = resolution.context;
    if (
      membership.tenantId !== tenantId
      || membership.companyId !== input.companyId
      || membership.tenantMembership.status !== 'active'
      || membership.companyMembership?.status !== 'active'
    ) {
      continue;
    }

    const company = await ports.getCompany(tenantId, input.companyId);
    if (!company || company.id !== input.companyId || company.tenantId !== tenantId) {
      return { ok: false, code: 'COMPANY_NOT_ALLOWED' };
    }
    if (company.status !== 'active') {
      return { ok: false, code: 'COMPANY_SUSPENDED' };
    }

    return { ok: true, tenantId, companyId: input.companyId, membership };
  }

  return { ok: false, code: 'COMPANY_NOT_ALLOWED' };
}

/** Papel do token a partir do vínculo: mesma tradução do login (authenticate-user.use-case). */
export function companySwitchTokenRole(membership: MembershipContext): ActorRole {
  const role = membershipRoleToActorRole(effectiveMembershipRole(membership.tenantRole, membership.companyRole));
  // F1-FIX3: papel de vínculo desconhecido não ganha sessão (falha fechada).
  if (!role) throw new CompanySwitchIssueError();
  return role;
}

export type CompanySwitchSessions = {
  switchSession<T>(
    input: SwitchSessionInput,
    issue: SwitchSessionIssuer<T>,
    options?: { reasonCode?: string },
  ): Promise<SwitchSessionResult<T> | undefined>;
};

/**
 * F1-FIX1 + F1-FIX3 item 5: revoga a sessão atual e cria a nova NUMA TRANSAÇÃO SÓ, mantendo a
 * revogação condicional (só se a atual ainda estiver ATIVA e com o hash de refresh que o pedido
 * apresentou). Se nenhuma linha mudar, outra troca (ou logout/renovação) já consumiu a sessão:
 * {@link CompanySwitchConflictError}, nada criado — duas trocas simultâneas terminam com UMA sessão
 * nova. A emissão do par acontece dentro da transação: se ela (ou a criação) falhar, tudo é desfeito
 * e a sessão atual continua válida com o mesmo refresh (antes ela já estava revogada).
 *
 * A sessão nova herda o prazo absoluto E o início (createdAt) da atual: trocar de empresa não estende
 * a sessão nem conta como "entrou agora" para a reautenticação recente.
 */
export async function reissueSessionForCompany(
  dependencies: {
    sessions: CompanySwitchSessions;
    tokenIssuer: TokenIssuer;
    /**
     * F1-D3: roda dentro da transação da troca, depois da emissão do par (no Postgres, com a
     * transação; em memória, sem). Erro aqui desfaz a troca inteira: a sessão atual continua valendo.
     */
    onSwitched?: (session: AuthSession, transaction?: DatabaseTransaction) => Promise<void>;
  },
  input: {
    current: AuthSession;
    /** Hash do refresh que o pedido provou ter (o do cookie, já conferido com a sessão). */
    currentRefreshTokenHash: string;
    target: Extract<CompanySwitchTarget, { ok: true }>;
    now?: Date;
  },
): Promise<{ session: AuthSession; tokens: TokenPair }> {
  const now = input.now ?? new Date();
  const membership = input.target.membership;
  const role = companySwitchTokenRole(membership);
  const otherCompanyIds = membership.allowedCompanyIds.filter((companyId) => companyId !== input.target.companyId);

  const result = await dependencies.sessions.switchSession({
    revoke: {
      sessionId: input.current.id,
      revokedAt: now.toISOString(),
      expectedRefreshTokenHash: input.currentRefreshTokenHash,
    },
    create: {
      userId: input.current.userId,
      tenantId: input.target.tenantId,
      // A primeira empresa da sessão é a empresa ativa (é a que o plugin de autenticação resolve).
      companyIds: [input.target.companyId, ...otherCompanyIds],
      allowedBusinessUnitIds: [...(membership.allowedBusinessUnitIds ?? [])],
      role,
      metadata: { ...input.current.metadata },
      expiresAt: input.current.expiresAt,
      createdAt: input.current.createdAt,
    },
  }, async (session, transaction) => {
    const issued = await dependencies.tokenIssuer.issueTokenPair({ session, allowedRoles: [role], issuedAt: now });
    if (!issued.success) throw new CompanySwitchIssueError();
    await dependencies.onSwitched?.(session, transaction);
    return {
      value: issued.tokens,
      refreshTokenHash: hashSessionToken(issued.tokens.refreshToken),
      refreshTokenVersion: session.refreshTokenVersion + 1,
      rotatedAt: now.toISOString(),
    };
  }, { reasonCode: SESSION_COMPANY_SWITCH_REASON });
  if (!result) throw new CompanySwitchConflictError();

  return { session: result.session, tokens: result.value };
}

/** F1-FIX1: a sessão atual já não está ativa com o refresh apresentado (troca concorrente). */
export class CompanySwitchConflictError extends Error {
  constructor() {
    super('Company switch lost the race for the current session.');
    this.name = 'CompanySwitchConflictError';
  }
}

export class CompanySwitchIssueError extends Error {
  constructor() {
    super('Company switch token issue failed.');
    this.name = 'CompanySwitchIssueError';
  }
}

