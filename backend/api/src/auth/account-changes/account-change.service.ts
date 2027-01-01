import { randomUUID } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';

import { DrizzleAccountFlowPersistenceClient } from '../account-flows/account-flow.database-client.js';
import { DrizzleAccountFlowRepository } from '../account-flows/account-flow.persistence.js';
import { hashSecret } from '../account-flows/account-flow.service.js';
import { authPasswordResetRequestOutbox } from '../account-flows/password-reset-outbox.schema.js';
import { passwordMark } from '../credentials/credential-mark.js';
import { DrizzleCredentialPersistenceClient } from '../credentials/credential.database-client.js';
import { DrizzleCredentialRepository } from '../credentials/credential.persistence.js';
import { passkeyChallenges, userPasskeys } from '../passkeys/passkey.schema.js';
import { PostgresSecondFactorRequestRepository } from '../second-factor-requests/second-factor-request.repository.js';
import { DrizzleAuthSessionAuditPersistenceClient } from '../session-audit/auth-session-audit.database-client.js';
import { DrizzleAuthSessionAuditRepository } from '../session-audit/auth-session-audit.persistence.js';
import { DrizzleSessionPersistenceClient } from '../sessions/session.database-client.js';
import { DrizzleSessionRepository } from '../sessions/session.persistence.js';
import { PostgresTotpRepository } from '../totp/totp.repository.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { DatabaseAccessRepository } from '../../access-control/access.repository.js';
import { AccessCheckUnavailableError, AccessService, rolesFromMembership } from '../../access-control/access.service.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { databaseInTransaction } from '../../database/transaction/database-in-transaction.js';
import { DeveloperApiKeyService } from '../../developer/developer-api-key.service.js';
import { DrizzleDeveloperApiKeyRepository } from '../../developer/drizzle-developer-api-key.repository.js';
import { MembershipRepositoryFactory, MembershipService } from '../../membership/index.js';
import { createTenantContext } from '../../tenant/index.js';
import { DrizzleUserPersistenceClient, DrizzleUserRepository, UsersService } from '../../users/index.js';

import type { AccountFlowRepository } from '../account-flows/account-flow.types.js';
import type { AccountFlowService } from '../account-flows/account-flow.service.js';
import type { CredentialRepository, CredentialsService } from '../credentials/index.js';
import type { PasswordHash } from '../password/index.js';
import type {
  SecondFactorRequest,
  SecondFactorRequestOrigin,
  SecondFactorRequestRepository,
  SecondFactorRequestResolution,
} from '../second-factor-requests/second-factor-request.repository.js';
import type { AuthSessionAuditRepository } from '../session-audit/auth-session-audit.types.js';
import type { AuthSession, SessionRepository, SessionsService } from '../sessions/index.js';
import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseHealthStatus } from '../../database/health/database-health.js';
import type { DatabaseService } from '../../database/index.js';
import type { User } from '../../users/index.js';

/*
 * Mudanças de senha e de posse da conta. Um lugar só para as regras que convite, recuperação, troca de
 * senha, entrada com Google e cadastro pela contratação têm em comum:
 *
 * - tudo de uma pessoa corre em fila (trava por pessoa) e numa transação só: link usado, senha, ativação,
 *   vínculo e encerramento das sessões valem juntos ou não valem;
 * - o convite só cria senha de conta que nunca teve uma, e essa conta fica com o e-mail não comprovado;
 * - quando o e-mail é comprovado (Google, link de recuperação), a senha, as chaves de acesso e as sessões de
 *   antes disso caem;
 * - o segundo fator nunca cai por aqui: ou a pessoa informa o código, ou a administração master libera o pedido
 *   de quem não o reconhece, e então a senha e as chaves caem junto. Ligar segundo fator ou chave de acesso exige
 *   o e-mail comprovado;
 * - toda credencial que cai deixa auditoria e aviso para a pessoa, na mesma transação.
 *
 * Sem banco, em testes e desenvolvimento, a fila é em memória e as etapas correm em ordem, sem desfazer. Em
 * produção, sem banco, nada começa (503).
 */

export type AccountChangeRejection =
  | 'link_unavailable'
  | 'account_exists'
  | 'user_unavailable'
  | 'password_changed'
  | 'session_ended'
  | 'second_factor_required'
  | 'email_unproven'
  | 'request_unavailable'
  | 'request_recently_refused'
  | 'request_outdated'
  | 'request_answered'
  | 'own_request'
  | 'company_membership_not_found'
  | 'company_membership_inactive'
  | 'membership_unavailable';

export class AccountChangeRejected extends Error {
  constructor(readonly reason: AccountChangeRejection) {
    super(`ACCOUNT_CHANGE_REJECTED:${reason}`);
    this.name = 'AccountChangeRejected';
  }
}

/** Produção sem banco: a mudança não começa, porque não haveria como desfazer a metade. */
export class AccountChangesUnavailable extends Error {
  readonly code = 'AUTH_TEMPORARILY_UNAVAILABLE';
  readonly statusCode = 503;
  readonly expose = true;
  readonly responseHeaders = { 'Retry-After': '30' };

  constructor() {
    super('Não foi possível concluir agora. Tente novamente em alguns minutos.');
    this.name = 'AccountChangesUnavailable';
  }
}

export type SuspendedApiKey = { name: string; maskedToken: string };
export type OpenSecondFactorRequest = SecondFactorRequest & { email: string; phone: string; name: string; emailVerified: boolean };

export type AccountChangeDependencies = {
  config: ConfigService;
  database: DatabaseService;
  users: UsersService;
  credentials: CredentialsService;
  sessions: SessionsService;
  membership: MembershipService;
  accountFlows: AccountFlowService;
  audit: Pick<AuthSessionAuditRepository, 'record'>;
  apiKeys: DeveloperApiKeyService;
  /** Permissões finas, sem banco (testes e desenvolvimento). */
  access(): AccessService;
  /** Verificação em duas etapas e pedidos guardados fora do banco (testes e desenvolvimento). */
  secondFactor: SecondFactorPort;
  secondFactorRequests: SecondFactorRequestRepository;
};

type SecondFactorPort = {
  isEnabled(userId: string): Promise<boolean>;
  /** Quando foi ligado; undefined: desligado. */
  confirmedAt(userId: string): Promise<Date | undefined>;
  /** Último código aceito; undefined: nenhum. */
  lastUsedAt(userId: string): Promise<Date | undefined>;
  /** Desliga sem código. */
  reset(userId: string): Promise<void>;
  /** Encerra os logins que esperam o código. */
  cancelPendingLogins(userId: string): Promise<void>;
};

export type InvitationTarget = { tenantId: string; companyId: string; userId: string };

type AccountPorts = {
  credentials: CredentialRepository;
  sessions: Pick<SessionRepository, 'listActiveSessionsByUser' | 'revokeSession' | 'markRefreshRotated'>;
  users: Pick<UsersService, 'getUserById' | 'activatePendingUser'>;
  membership: MembershipService;
  links: Pick<AccountFlowRepository, 'acceptTeamInvitation' | 'consumePasswordResetToken' | 'revokePendingPasswordResetTokensForUser'>;
  audit: Pick<AuthSessionAuditRepository, 'record'>;
  apiKeys: DeveloperApiKeyService;
  secondFactor: SecondFactorPort;
  requests: SecondFactorRequestRepository;
  /** false: não havia nenhuma. */
  removePasskeys(userId: string): Promise<boolean>;
  /** Põe na fila o e-mail que avisa a pessoa da mudança. */
  notify(userId: string): Promise<void>;
  /** Põe mais uma pessoa na fila desta mudança. */
  lock(userId: string): Promise<void>;
  /** Banco preso à transação; ausente em memória. */
  database?: DatabaseService;
};

const NOTICE_TTL_MS = 24 * 60 * 60 * 1000;
const queues = new WeakMap<CredentialsService, Map<string, Promise<unknown>>>();

export class AccountChangeService {
  constructor(private readonly dependencies: AccountChangeDependencies) {}

  /** Conta nova: usa o convite, cria a senha, ativa a pessoa e o vínculo. */
  async acceptInvitationWithPassword(input: { token: string; target: InvitationTarget; passwordHash: PasswordHash }): Promise<User> {
    const { userId } = input.target;
    return this.run(userId, async (ports) => {
      const user = await ports.users.getUserById(userId);
      if (user?.status !== 'pending' || await ports.credentials.getByUserId(userId)) throw new AccountChangeRejected('account_exists');
      await consumeInvitation(ports, input.token, userId);
      const created = await ports.credentials.createPasswordHash({
        userId,
        passwordHash: input.passwordHash,
        passwordAlgorithm: 'argon2id',
        passwordVersion: 1,
        status: 'active',
        emailVerified: false,
      });
      if (!created) throw new AccountChangeRejected('account_exists');
      return activateInvited(ports, input.target);
    });
  }

  /** Conta que já existe: quem chama já provou que a pessoa é a convidada. A senha não é lida nem mudada. */
  async acceptInvitationAsOwner(input: { token: string; target: InvitationTarget }): Promise<User> {
    return this.run(input.target.userId, async (ports) => {
      await consumeInvitation(ports, input.token, input.target.userId);
      return activateInvited(ports, input.target);
    });
  }

  /**
   * Recuperação por link do e-mail: usa o link, grava a senha e encerra todas as sessões. Quem só entrava com o
   * Google cria aqui a primeira senha. As chaves de API da pessoa ficam suspensas até ela religar.
   */
  async resetPassword(input: {
    token: string;
    userId: string;
    passwordHash: PasswordHash;
    /** Código do segundo fator já conferido; sem ele, conta com segundo fator não segue. */
    secondFactor?: 'totp' | 'recovery_code';
  }): Promise<{ suspendedApiKeys: SuspendedApiKey[] }> {
    const { userId, passwordHash } = input;
    const outcome = await this.run(userId, async (ports) => {
      if (!input.secondFactor && await ports.secondFactor.isEnabled(userId)) throw new AccountChangeRejected('second_factor_required');
      const credential = await ports.credentials.getByUserId(userId);
      if (!credential && (await ports.users.getUserById(userId))?.status !== 'active') throw new AccountChangeRejected('link_unavailable');
      const consumed = await ports.links.consumePasswordResetToken(hashSecret(input.token));
      if (consumed?.userId !== userId) throw new AccountChangeRejected('link_unavailable');
      if (input.secondFactor) await cancelRequest(ports, userId);
      const removed: string[] = input.secondFactor === 'recovery_code' ? ['RECOVERY_CODE_USED'] : [];
      if (credential) {
        await ports.credentials.rotatePasswordHash({
          userId, passwordHash, passwordAlgorithm: 'argon2id', passwordVersion: credential.passwordVersion + 1, emailVerified: true,
        });
        removed.push('PASSWORD_REPLACED');
      } else if (!await ports.credentials.createPasswordHash({
        userId, passwordHash, passwordAlgorithm: 'argon2id', passwordVersion: 1, status: 'active', emailVerified: true,
      })) throw new AccountChangeRejected('link_unavailable');
      if (credential?.emailVerified === false && await ports.removePasskeys(userId)) removed.push('PASSKEYS_BEFORE_EMAIL_PROOF');
      const suspendedApiKeys = await suspendApiKeys(ports, userId, removed);
      await ports.links.revokePendingPasswordResetTokensForUser(userId);
      await recordRemoved(ports, userId, removed);
      return { suspendedApiKeys, revoked: await revokeSessions(ports, userId) };
    });
    await this.dependencies.sessions.completeUserRevocation({ userId, revoked: outcome.revoked, reasonCode: 'PASSWORD_RESET' });
    return { suspendedApiKeys: outcome.suspendedApiKeys };
  }

  /** Troca com a senha atual: encerra as outras sessões e renova o refresh da atual. */
  async changePassword(input: {
    userId: string;
    passwordHash: PasswordHash;
    /** Versão da senha que foi conferida: se outra mudança entrou antes, esta não vale. */
    verifiedPasswordVersion: number;
    session: { id: string; refreshTokenHash: string };
  }): Promise<{ revokedCount: number }> {
    const { userId, session } = input;
    const revoked = await this.run(userId, async (ports) => {
      const credential = await ports.credentials.getByUserId(userId);
      if (credential?.status !== 'active' || credential.passwordVersion !== input.verifiedPasswordVersion) {
        throw new AccountChangeRejected('password_changed');
      }
      const current = (await ports.sessions.listActiveSessionsByUser(userId)).find((item) => item.id === session.id);
      if (!current) throw new AccountChangeRejected('session_ended');
      await ports.credentials.rotatePasswordHash({
        userId,
        passwordHash: input.passwordHash,
        passwordAlgorithm: 'argon2id',
        passwordVersion: credential.passwordVersion + 1,
      });
      await ports.links.revokePendingPasswordResetTokensForUser(userId);
      await recordRemoved(ports, userId, ['PASSWORD_REPLACED']);
      await ports.sessions.markRefreshRotated({
        sessionId: session.id,
        refreshTokenHash: session.refreshTokenHash,
        refreshTokenVersion: current.refreshTokenVersion + 1,
        rotatedAt: new Date().toISOString(),
      });
      return revokeSessions(ports, userId, { keepSessionId: session.id });
    });
    return this.dependencies.sessions.completeUserRevocation({
      userId, revoked, keepSessionId: session.id, reasonCode: 'PASSWORD_CHANGED',
    });
  }

  /**
   * O provedor confirmou o e-mail. Conta pendente é ativada; se a senha era de antes da comprovação, ela, as
   * sessões, as chaves de acesso e de API e os links de recuperação deixam de valer. O segundo fator continua.
   */
  async confirmEmailOwnership(userId: string): Promise<User | undefined> {
    const outcome = await this.run(userId, async (ports) => {
      const user = await ports.users.activatePendingUser(userId);
      const credential = user ? await ports.credentials.getByUserId(userId) : undefined;
      if (credential?.emailVerified !== false) return { user, revoked: undefined };
      await ports.credentials.retirePassword(userId);
      const removed = ['PASSWORD_BEFORE_EMAIL_PROOF'];
      if (await ports.removePasskeys(userId)) removed.push('PASSKEYS_BEFORE_EMAIL_PROOF');
      await suspendApiKeys(ports, userId, removed);
      await ports.links.revokePendingPasswordResetTokensForUser(userId);
      await recordRemoved(ports, userId, removed);
      return { user, revoked: await revokeSessions(ports, userId) };
    });
    if (outcome.revoked) {
      await this.dependencies.sessions.completeUserRevocation({ userId, revoked: outcome.revoked, reasonCode: 'EMAIL_OWNERSHIP_CONFIRMED' });
    }
    return outcome.user;
  }

  /**
   * Cadastro pela contratação (o link chega só pelo e-mail): `consumeLink` marca o link como usado na mesma
   * transação; sem banco recebe undefined.
   */
  async setOwnerPassword(input: {
    userId: string;
    passwordHash: PasswordHash;
    consumeLink(database: DatabaseService | undefined): Promise<void>;
  }): Promise<void> {
    const { userId } = input;
    const revoked = await this.run(userId, async (ports) => {
      await input.consumeLink(ports.database);
      const credential = await ports.credentials.getByUserId(userId);
      await ports.credentials.savePasswordHash({
        userId,
        passwordHash: input.passwordHash,
        passwordAlgorithm: 'argon2id',
        passwordVersion: (credential?.passwordVersion ?? 0) + 1,
        status: 'active',
        emailVerified: true,
      });
      if (credential) {
        const removed = ['PASSWORD_REPLACED'];
        if (credential.emailVerified === false && await ports.removePasskeys(userId)) removed.push('PASSKEYS_BEFORE_EMAIL_PROOF');
        await suspendApiKeys(ports, userId, removed);
        await recordRemoved(ports, userId, removed);
      }
      await ports.links.revokePendingPasswordResetTokensForUser(userId);
      return revokeSessions(ports, userId);
    });
    await this.dependencies.sessions.completeUserRevocation({ userId, revoked, reasonCode: 'PASSWORD_RESET' });
  }

  /**
   * Papel ou situação na empresa: a mudança, o fim das sessões da pessoa no inquilino e das chaves de API de quem
   * deixa de administrar valem juntos. Repetir o pedido encerra de novo o que nasceu depois.
   */
  async changeMembership<T>(input: {
    userId: string;
    tenantId: string;
    companyId: string;
    actorId: string;
    requestId: string;
    update(membership: MembershipService): Promise<T | undefined>;
    keepsApiKeys(updated: T): boolean;
  }): Promise<T | undefined> {
    const { userId, tenantId, companyId, actorId, requestId } = input;
    const outcome = await this.run(userId, async (ports) => {
      const updated = await input.update(ports.membership);
      if (!updated) return undefined;
      if (!input.keepsApiKeys(updated) && await ports.apiKeys.revokeCreatedBy({ tenantId, companyId, userId, actorId, requestId }) > 0) {
        await recordRemoved(ports, userId, ['API_KEYS_SUSPENDED']);
      }
      return { updated, revoked: await revokeSessions(ports, userId, { tenantId }) };
    });
    if (!outcome) return undefined;
    await this.dependencies.sessions.completeUserRevocation({ userId, tenantId, revoked: outcome.revoked, reasonCode: 'MEMBERSHIP_CHANGED' });
    return outcome.updated;
  }

  /**
   * Permissões finas (perfil de acesso): a mudança e o fim das sessões e das chaves de API de quem ela atinge valem
   * juntos. `candidates` entra na fila antes da mudança; `endAccess` recebe quem foi atingido de fato, lido depois
   * dela. Quem faz a mudança continua na sessão do pedido; as outras sessões dessa pessoa caem.
   */
  async changeAccess<T>(input: {
    tenantId: string;
    companyId: string;
    actorId: string;
    requestId: string;
    actorSessionId?: string | undefined;
    candidates: string[];
    change(database: DatabaseService | undefined, endAccess: (userIds: string[]) => Promise<void>): Promise<T>;
  }): Promise<T> {
    const { tenantId, companyId, actorId, requestId } = input;
    const ended = new Map<string, AuthSession[]>();
    const kept = (userId: string) => (userId === actorId && input.actorSessionId ? { keepSessionId: input.actorSessionId } : {});
    const result = await this.runAll(input.candidates, (ports) => input.change(ports.database, async (userIds) => {
      for (const userId of [...new Set(userIds)].sort()) {
        if (!input.candidates.includes(userId)) await ports.lock(userId);
        if (await ports.apiKeys.revokeCreatedBy({ tenantId, companyId, userId, actorId, requestId }) > 0) {
          await recordRemoved(ports, userId, ['API_KEYS_SUSPENDED']);
        }
        ended.set(userId, await revokeSessions(ports, userId, { tenantId, ...kept(userId) }));
      }
    }));
    for (const [userId, revoked] of ended) {
      await this.dependencies.sessions.completeUserRevocation({ userId, tenantId, revoked, ...kept(userId), reasonCode: 'ACCESS_PROFILE_CHANGED' });
    }
    return result;
  }

  /**
   * Ligar segundo fator ou chave de acesso: na fila da pessoa, com o e-mail comprovado e a sessão do pedido ainda
   * ativa. `work` recebe o banco preso à transação (em memória, undefined) e, para o segundo fator, o cancelamento do
   * pedido aberto: vale junto com a credencial ou nada vale.
   */
  async enrollCredential<T>(
    input: { userId: string; sessionId: string },
    work: (database: DatabaseService | undefined, cancelOpenRequest: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return this.run(input.userId, async (ports) => {
      if ((await ports.credentials.getByUserId(input.userId))?.emailVerified === false) throw new AccountChangeRejected('email_unproven');
      const sessions = await ports.sessions.listActiveSessionsByUser(input.userId);
      if (!sessions.some((session) => session.id === input.sessionId)) throw new AccountChangeRejected('session_ended');
      return work(ports.database, () => cancelRequest(ports, input.userId));
    });
  }

  /**
   * Criar, mudar, renovar ou religar chave de API: na fila da pessoa, a mesma de quem muda o acesso dela, com a sessão do pedido ainda
   * ativa e a permissão lida de novo ali dentro. A chave só nasce para quem administra naquele instante.
   */
  async changeApiKeys<T>(
    input: { actorId: string; sessionId?: string | undefined; tenantId: string; companyId: string },
    work: (apiKeys: DeveloperApiKeyService) => Promise<T>,
  ): Promise<T> {
    const { actorId, sessionId, tenantId, companyId } = input;
    return this.run(actorId, async (ports) => {
      if (sessionId && !(await ports.sessions.listActiveSessionsByUser(actorId)).some((session) => session.id === sessionId)) {
        throw new AccountChangeRejected('session_ended');
      }
      const target = { resource: 'settings', action: 'edit' } as const;
      const access = await currentAccess(ports, this.dependencies.access, { actorId, tenantId, companyId });
      const decision = access ? decideAccess(actorId, access, target) : { allowed: false as const, code: 'ACCESS_ACTION_DENIED' as const };
      if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, target));
      return work(ports.apiKeys);
    });
  }

  /**
   * Quem não reconhece o segundo fator: registra o pedido (um aberto por pessoa) e avisa. Não libera nada. Depois de
   * uma recusa há um intervalo até o próximo.
   */
  async requestSecondFactorReview(input: { userId: string; origin: SecondFactorRequestOrigin }): Promise<void> {
    const { userId } = input;
    await this.run(userId, async (ports) => {
      if (!await ports.secondFactor.isEnabled(userId)) throw new AccountChangeRejected('request_unavailable');
      // Um pedido que a pessoa já respondeu com o código não segura o novo.
      const lastUsedAt = await ports.secondFactor.lastUsedAt(userId);
      if (lastUsedAt) await cancelRequest(ports, userId, lastUsedAt);
      const opening = await ports.requests.open(input);
      if (opening === 'recently_refused') throw new AccountChangeRejected('request_recently_refused');
      if (opening === 'already_open') return;
      await ports.audit.record({ action: 'second_factor_request', status: 'success', userId, reasonCode: 'SECOND_FACTOR_REQUEST_OPENED' });
      await ports.notify(userId);
    });
  }

  /** A pessoa usou o código ou desligou o segundo fator: o pedido aberto deixa de valer. */
  async cancelSecondFactorRequest(userId: string): Promise<void> {
    await this.run(userId, (ports) => cancelRequest(ports, userId));
  }

  async listSecondFactorRequests(platformActorId: string, page = { limit: 50, offset: 0 }): Promise<OpenSecondFactorRequest[]> {
    const { users, credentials } = this.dependencies;
    const requests = await (await this.requests()).listOpen(platformActorId, page);
    return Promise.all(requests.map(async (request) => {
      const [user, credential] = await Promise.all([users.getUserById(request.userId), credentials.getByUserId(request.userId)]);
      return {
        ...request,
        email: user?.email ?? '',
        phone: user?.profile.phone ?? '',
        name: user?.profile.displayName ?? '',
        emailVerified: credential?.emailVerified !== false,
      };
    }));
  }

  /**
   * Decisão da administração master, nunca sobre o próprio pedido. Liberar desliga o segundo fator e aposenta também
   * a senha, as chaves de acesso e de API e as sessões: a pessoa volta pela recuperação do e-mail ou pelo Google. Se
   * o segundo fator foi ligado depois do pedido, o pedido não vale para ele. Se a pessoa usou o código depois do pedido,
   * ela controla o segundo fator: o pedido é cancelado aqui, mesmo que o cancelamento na entrada não tenha sido gravado.
   */
  async resolveSecondFactorRequest(input: { id: string; platformActorId: string } & SecondFactorRequestResolution): Promise<void> {
    const request = await (await this.requests()).findOpen(input.platformActorId, input.id);
    if (!request) throw new AccountChangeRejected('request_unavailable');
    const { userId } = request;
    if (userId === input.platformActorId) throw new AccountChangeRejected('own_request');
    const release = input.decision === 'release';
    const outcome = await this.run(userId, async (ports) => {
      if (release) {
        const confirmedAt = await ports.secondFactor.confirmedAt(userId);
        if (!confirmedAt || confirmedAt.getTime() > Date.parse(request.createdAt)) throw new AccountChangeRejected('request_outdated');
        const lastUsedAt = await ports.secondFactor.lastUsedAt(userId);
        if (lastUsedAt && lastUsedAt.getTime() > Date.parse(request.createdAt)) {
          await cancelRequest(ports, userId, lastUsedAt);
          return 'answered' as const;
        }
      }
      if (!await ports.requests.close(input)) throw new AccountChangeRejected('request_unavailable');
      await ports.audit.record({
        action: 'second_factor_request', status: release ? 'success' : 'denied', userId,
        reasonCode: release ? 'SECOND_FACTOR_REQUEST_RELEASED' : 'SECOND_FACTOR_REQUEST_REFUSED',
      });
      if (!release) {
        await ports.notify(userId);
        return undefined;
      }
      return retireAccess(ports, userId);
    });
    if (outcome === 'answered') throw new AccountChangeRejected('request_answered');
    if (outcome) await this.dependencies.sessions.completeUserRevocation({ userId, revoked: outcome, reasonCode: 'SECOND_FACTOR_RELEASED' });
  }

  /**
   * Só pelo comando do servidor (scripts/platform-owner-access-review.ts): encerra todo o acesso de uma conta da
   * administração master, como na liberação de um pedido.
   */
  async retireAllAccess(userId: string): Promise<void> {
    const revoked = await this.run(userId, async (ports) => {
      await cancelRequest(ports, userId);
      return retireAccess(ports, userId);
    });
    await this.dependencies.sessions.completeUserRevocation({ userId, revoked, reasonCode: 'SECURITY_UPDATE' });
  }

  /** Marca da credencial, guardada quando a pessoa prova quem é e comparada depois que a sessão nasce. */
  async credentialMark(userId: string): Promise<string> {
    const credential = await this.dependencies.credentials.getByUserId(userId);
    return credential ? passwordMark(credential.passwordVersion, credential.status) : 'none';
  }

  /** A sessão nova só vale se a conta continua ativa e a credencial é a mesma que foi conferida. */
  async keepSessionIfUnchanged(input: { userId: string; sessionId: string; credential: string | undefined }): Promise<boolean> {
    const [user, mark] = await Promise.all([this.dependencies.users.getUserById(input.userId), this.credentialMark(input.userId)]);
    if (user?.status === 'active' && mark === input.credential) return true;
    await this.dependencies.sessions.revokeSession({ sessionId: input.sessionId }, { reasonCode: 'CREDENTIAL_CHANGED' });
    return false;
  }

  /** Para quem gasta algo antes da mudança (tentativa do link): em produção sem banco, para antes. */
  async assertAvailable(): Promise<void> {
    await this.transactionHealth();
  }

  private async requests(): Promise<SecondFactorRequestRepository> {
    return await this.transactionHealth()
      ? new PostgresSecondFactorRequestRepository(this.dependencies.database)
      : this.dependencies.secondFactorRequests;
  }

  private async transactionHealth(): Promise<DatabaseHealthStatus | undefined> {
    const health = await this.dependencies.database.health().catch(() => undefined);
    if (health?.status === 'connected') return health;
    if (this.dependencies.config.get('NODE_ENV') === 'production') throw new AccountChangesUnavailable();
    return undefined;
  }

  private run<T>(userId: string, work: (ports: AccountPorts) => Promise<T>): Promise<T> {
    return this.runAll([userId], work);
  }

  /** Várias pessoas numa mudança só: as travas são pegas sempre na mesma ordem. */
  private async runAll<T>(userIds: string[], work: (ports: AccountPorts) => Promise<T>): Promise<T> {
    const { config, database } = this.dependencies;
    const ordered = [...new Set(userIds)].sort();
    const health = await this.transactionHealth();
    if (!health) return this.inMemory(ordered, work);

    return database.getClient().transaction(async (transaction) => {
      const lock = async (userId: string) => {
        await transaction.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`dz23:account:${userId}`}, 0))`);
      };
      for (const userId of ordered) await lock(userId);
      const bound = databaseInTransaction(database, transaction, health);
      const totp = new PostgresTotpRepository(bound);
      const users = new UsersService(new DrizzleUserRepository(new DrizzleUserPersistenceClient(bound)));
      const apiKeys = new DrizzleDeveloperApiKeyRepository(bound);
      return work({
        credentials: new DrizzleCredentialRepository(new DrizzleCredentialPersistenceClient(bound)),
        sessions: new DrizzleSessionRepository(new DrizzleSessionPersistenceClient(bound)),
        users,
        membership: new MembershipService(new MembershipRepositoryFactory(config, bound)),
        links: new DrizzleAccountFlowRepository(new DrizzleAccountFlowPersistenceClient(bound)),
        audit: new DrizzleAuthSessionAuditRepository(new DrizzleAuthSessionAuditPersistenceClient(bound)),
        apiKeys: new DeveloperApiKeyService({ create: async () => apiKeys }),
        secondFactor: {
          isEnabled: async (id) => Boolean((await totp.find(id))?.confirmedAt),
          confirmedAt: async (id) => (await totp.find(id))?.confirmedAt ?? undefined,
          lastUsedAt: async (id) => (await totp.find(id))?.lastUsedAt ?? undefined,
          reset: (id) => totp.remove(id),
          cancelPendingLogins: (id) => totp.cancelChallenges(id),
        },
        requests: new PostgresSecondFactorRequestRepository(bound),
        removePasskeys: async (id) => {
          await transaction.delete(passkeyChallenges).where(eq(passkeyChallenges.userId, id));
          return (await transaction.delete(userPasskeys).where(eq(userPasskeys.userId, id)).returning({ id: userPasskeys.id })).length > 0;
        },
        notify: async (id) => {
          const user = await users.getUserById(id);
          if (!user) return;
          await transaction.insert(authPasswordResetRequestOutbox).values({
            id: randomUUID(), recipientEmail: user.email, deliveryKind: 'security_notice', expiresAt: new Date(Date.now() + NOTICE_TTL_MS),
          });
        },
        lock,
        database: bound,
      });
    });
  }

  private async inMemory<T>([userId, ...others]: string[], work: (ports: AccountPorts) => Promise<T>): Promise<T> {
    const { credentials, sessions, users, membership, accountFlows, audit, apiKeys, secondFactor, secondFactorRequests } = this.dependencies;
    const ports = async (): Promise<AccountPorts> => ({
      // As sessões vão direto no repositório: o histórico é gravado uma vez só, em completeUserRevocation.
      credentials, sessions: await sessions.repository(), users, membership, links: await accountFlows.repository(), audit, apiKeys, secondFactor,
      requests: secondFactorRequests, removePasskeys: async () => false, notify: async () => undefined, lock: async () => undefined,
    });
    if (userId === undefined) return work(await ports());
    const queue = queues.get(credentials) ?? new Map<string, Promise<unknown>>();
    queues.set(credentials, queue);
    const turn = (queue.get(userId) ?? Promise.resolve()).then(async () => (others.length > 0 ? this.inMemory(others, work) : work(await ports())));
    const settled = turn.catch(() => undefined);
    queue.set(userId, settled);
    try {
      return await turn;
    } finally {
      if (queue.get(userId) === settled) queue.delete(userId);
    }
  }
}

/** O acesso da pessoa como está agora, lido na transação da mudança. null: sem vínculo ativo. */
async function currentAccess(ports: AccountPorts, inMemory: () => AccessService, input: { actorId: string; tenantId: string; companyId: string }) {
  const { actorId, tenantId, companyId } = input;
  const context = createTenantContext({
    identity: { tenantId, companyId, actorId }, scope: 'actor', source: 'authenticated_actor', policy: { allowedCompanyIds: [companyId] },
  });
  try {
    const resolution = await ports.membership.resolveMembership(context, { actorId, tenantId, companyId });
    if (!resolution.success) return null;
    const access = ports.database ? new AccessService(new DatabaseAccessRepository(ports.database)) : inMemory();
    return await access.effectiveFor(tenantId, companyId, actorId, rolesFromMembership(resolution.context));
  } catch (error) {
    throw new AccessCheckUnavailableError(error);
  }
}

async function consumeInvitation(ports: AccountPorts, token: string, userId: string): Promise<void> {
  const consumed = await ports.links.acceptTeamInvitation(hashSecret(token));
  if (consumed?.userId !== userId) throw new AccountChangeRejected('link_unavailable');
}

async function activateInvited(ports: AccountPorts, target: InvitationTarget): Promise<User> {
  const user = await ports.users.activatePendingUser(target.userId);
  if (!user) throw new AccountChangeRejected('user_unavailable');
  const activated = await ports.membership.activateInvitedMemberships(invitationContext(target), {
    tenantId: target.tenantId, companyId: target.companyId, actorId: target.userId,
  });
  if (!activated.tenantMembership || !activated.companyMembership) {
    throw new AccountChangeRejected(activated.reason ?? 'membership_unavailable');
  }
  return user;
}

/** Escopo do sistema na empresa do convite. */
export function invitationContext(target: { tenantId: string; companyId: string }) {
  return createTenantContext({
    identity: { tenantId: target.tenantId, companyId: target.companyId },
    scope: 'company',
    source: 'system_operation',
    policy: { requireTenant: true, requireCompany: true, allowSystemOperation: true, allowedCompanyIds: [target.companyId] },
    systemOperation: true,
  });
}

/** `before`: só o pedido feito antes dessa hora. */
async function cancelRequest(ports: AccountPorts, userId: string, before?: Date): Promise<void> {
  if (!await ports.requests.cancelOpen(userId, before)) return;
  await ports.audit.record({ action: 'second_factor_request', status: 'success', userId, reasonCode: 'SECOND_FACTOR_REQUEST_CANCELLED' });
}

/** Segundo fator, senha, chaves de acesso, chaves de API, links de recuperação e sessões: tudo cai junto. */
async function retireAccess(ports: AccountPorts, userId: string): Promise<AuthSession[]> {
  const removed: string[] = [];
  if (await ports.secondFactor.isEnabled(userId)) removed.push('SECOND_FACTOR_RELEASED');
  await ports.secondFactor.reset(userId);
  if (await ports.credentials.getByUserId(userId)) {
    await ports.credentials.retirePassword(userId);
    removed.push('PASSWORD_RETIRED');
  }
  if (await ports.removePasskeys(userId)) removed.push('PASSKEYS_RETIRED');
  await suspendApiKeys(ports, userId, removed);
  await ports.links.revokePendingPasswordResetTokensForUser(userId);
  await recordRemoved(ports, userId, removed);
  return revokeSessions(ports, userId);
}

async function suspendApiKeys(ports: AccountPorts, userId: string, removed: string[]): Promise<SuspendedApiKey[]> {
  const suspended = await ports.apiKeys.suspendAllCreatedBy({ userId, requestId: `account-recovery-${randomUUID()}` });
  if (suspended.length > 0) removed.push('API_KEYS_SUSPENDED');
  return suspended;
}

/** Credencial que deixou de valer: auditoria que a pessoa vê e aviso por e-mail. */
async function recordRemoved(ports: AccountPorts, userId: string, reasonCodes: string[]): Promise<void> {
  if (reasonCodes.length === 0) return;
  for (const reasonCode of reasonCodes) await ports.audit.record({ action: 'credential_removed', status: 'success', userId, reasonCode });
  await ports.notify(userId);
}

async function revokeSessions(ports: AccountPorts, userId: string, scope: { keepSessionId?: string; tenantId?: string } = {}): Promise<AuthSession[]> {
  await ports.secondFactor.cancelPendingLogins(userId);
  const revokedAt = new Date().toISOString();
  const revoked: AuthSession[] = [];
  for (const session of await ports.sessions.listActiveSessionsByUser(userId, scope.tenantId)) {
    if (session.id === scope.keepSessionId || (scope.tenantId && session.tenantId !== scope.tenantId)) continue;
    const ended = await ports.sessions.revokeSession({ sessionId: session.id, revokedAt });
    if (ended) revoked.push(ended);
  }
  return revoked;
}
