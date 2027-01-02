import { randomBytes, randomUUID } from 'node:crypto';

import { and, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';

import { DrizzleAccountFlowPersistenceClient } from '../account-flows/account-flow.database-client.js';
import { DrizzleAccountFlowRepository } from '../account-flows/account-flow.persistence.js';
import { hashSecret } from '../account-flows/account-flow.service.js';
import { authPasswordResetRequestOutbox } from '../account-flows/password-reset-outbox.schema.js';
import { passwordMark } from '../credentials/credential-mark.js';
import { DrizzleCredentialPersistenceClient } from '../credentials/credential.database-client.js';
import { DrizzleCredentialRepository } from '../credentials/credential.persistence.js';
import { googleAuthIdentities } from '../google/google-auth.schema.js';
import { passkeyChallenges, userPasskeys } from '../passkeys/passkey.schema.js';
import { publicPasskey } from '../passkeys/passkey.service.js';
import { PostgresSecondFactorRequestRepository } from '../second-factor-requests/second-factor-request.repository.js';
import { DrizzleAuthSessionAuditPersistenceClient } from '../session-audit/auth-session-audit.database-client.js';
import { DrizzleAuthSessionAuditRepository } from '../session-audit/auth-session-audit.persistence.js';
import { EMAIL_PROOF_RECORDED } from '../session-audit/email-proof-review.js';
import { DrizzleSessionPersistenceClient } from '../sessions/session.database-client.js';
import { DrizzleSessionRepository } from '../sessions/session.persistence.js';
import { PostgresAccountRecoveryCodesRepository } from '../totp/account-recovery-codes.repository.js';
import { PostgresTotpRepository } from '../totp/totp.repository.js';
import { latest, newestMethod } from '../totp/totp.service.js';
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
import type { CredentialRepository, CredentialsService, UserCredential } from '../credentials/index.js';
import type { PublicPasskey } from '../passkeys/passkey.service.js';
import type { PasswordHash } from '../password/index.js';
import type {
  NewSecondFactorRequest,
  OwnSecondFactorRequest,
  SecondFactorRequest,
  SecondFactorRequestRepository,
  SecondFactorRequestResolution,
} from '../second-factor-requests/second-factor-request.repository.js';
import type { AuthSessionAuditRepository } from '../session-audit/auth-session-audit.types.js';
import type { AuthSession, SessionRepository, SessionsService } from '../sessions/index.js';
import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseHealthStatus } from '../../database/health/database-health.js';
import type { DatabaseService } from '../../database/index.js';
import type { User } from '../../users/index.js';
import type { SecurityNotice } from './security-notice.js';

/*
 * Mudanças de senha e de posse da conta. Um lugar só para as regras que convite, recuperação, troca de
 * senha, entrada com Google e cadastro pela contratação têm em comum:
 *
 * - tudo de uma pessoa corre em fila (trava por pessoa) e numa transação só: link usado, senha, ativação,
 *   vínculo e encerramento das sessões valem juntos ou não valem;
 * - o convite só cria senha de conta que nunca teve uma, e essa conta fica com o e-mail não comprovado;
 * - quando o e-mail é comprovado (Google, link de recuperação), a senha, as chaves de acesso e as sessões de
 *   antes disso caem;
 * - recuperação de conta com o e-mail já comprovado: as chaves de acesso ficam suspensas. A pessoa reativa cada uma
 *   provando que está com o aparelho e remove as outras. Suspensa não entra, não confirma e não conta como entrada;
 * - o segundo fator só cai de três jeitos: a pessoa informa o código; o dono da empresa ou a administração master libera o pedido
 *   de quem o perdeu, e então a senha e as chaves caem junto; ou a pessoa provou o e-mail e a senha, esperou 72 horas com todos os
 *   donos avisados e redefine a senha por um link novo. Nos dois últimos o prazo acaba: ela entra só para ativar de novo. Usar o
 *   segundo fator durante a espera cancela o pedido. Ligar segundo fator ou chave de acesso exige o e-mail comprovado;
 * - ninguém fica sem entrada: a última entre senha ativa, Google vinculado e chave de acesso não sai. O segundo fator e
 *   os códigos de recuperação não contam, porque só completam outra;
 * - toda credencial que nasce, volta ou cai deixa auditoria e aviso para a pessoa, na mesma transação. O e-mail sai depois,
 *   pela fila, com novas tentativas: não atrasa nem derruba a mudança.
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
  | 'email_proof_by_link'
  | 'last_sign_in_method'
  | 'passkey_not_found'
  | 'review_unavailable'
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

/** Bilhete de uso único, entregue só na resposta da redefinição, para a pessoa rever as chaves suspensas. */
export type PasskeyReview = { ticket: string; expiresAt: string; passkeys: PublicPasskey[] };
/** Quem reativa: a sessão aberta ou o bilhete da redefinição. */
export type PasskeyReviewer = { userId: string } & ({ sessionId: string } | { ticketId: string });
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
  /** O segundo fator já é exigido neste ambiente? Ausente: não. */
  secondFactorEnforced?(): Promise<boolean>;
};

type SecondFactorPort = {
  isEnabled(userId: string): Promise<boolean>;
  /** Quando nasceu o método mais novo entre o segundo fator e os códigos de recuperação; undefined: nenhum. */
  newestMethodAt(userId: string): Promise<Date | undefined>;
  /** Último código aceito; undefined: nenhum. */
  lastUsedAt(userId: string): Promise<Date | undefined>;
  /** Desliga sem código e apaga os códigos de recuperação. */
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
  removePasskey(userId: string, passkeyId: string): Promise<void>;
  listPasskeys(userId: string): Promise<Array<{ id: string; createdAt: Date; suspendedAt: Date | null }>>;
  /** Suspende todas, encerra os desafios em andamento e abre o bilhete da revisão; undefined: não havia chave. */
  suspendPasskeys(userId: string): Promise<PasskeyReview | undefined>;
  removeSuspendedPasskeys(userId: string): Promise<number>;
  isReviewOpen(userId: string, ticketId: string): Promise<boolean>;
  hasGoogleIdentity(userId: string): Promise<boolean>;
  /** Esta pessoa está entre as que precisam do segundo fator? */
  needsSecondFactor(userId: string): Promise<boolean>;
  /** O prazo acaba agora: a pessoa entra só para ativar. */
  endSecondFactorGrace(userId: string): Promise<void>;
  /** Donos das empresas da pessoa, menos ela. */
  ownersOf(userId: string): Promise<string[]>;
  /** Encerra o bilhete da revisão sem mexer nas chaves. */
  closeReview(userId: string): Promise<void>;
  /** Põe na fila o e-mail que avisa a pessoa da mudança. */
  notify(userId: string, notice?: SecurityNotice): Promise<void>;
  /** Põe mais uma pessoa na fila desta mudança. */
  lock(userId: string): Promise<void>;
  /** Banco preso à transação; ausente em memória. */
  database?: DatabaseService;
};

const NOTICE_TTL_MS = 24 * 60 * 60 * 1000;
const REVIEW_TTL_MS = 15 * 60 * 1000;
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
   * Google cria aqui a primeira senha. As chaves de API da pessoa ficam suspensas até o dono da empresa religar; as de acesso, até ela
   * reativar com o aparelho (`passkeyReview`).
   */
  async resetPassword(input: {
    token: string;
    userId: string;
    passwordHash: PasswordHash;
    /** Código do segundo fator já conferido; sem ele, conta com segundo fator não segue. */
    secondFactor?: 'totp' | 'recovery_code';
    device?: string;
  }): Promise<{ suspendedApiKeys: SuspendedApiKey[]; passkeyReview?: PasskeyReview }> {
    const { userId, passwordHash } = input;
    const outcome = await this.run(userId, async (ports) => {
      const readyAt = input.secondFactor ? undefined : await ports.requests.waitingUntil(userId);
      const ready = readyAt !== undefined && readyAt.getTime() <= Date.now();
      if (!input.secondFactor && !ready && await ports.secondFactor.isEnabled(userId)) throw new AccountChangeRejected('second_factor_required');
      const credential = await ports.credentials.getByUserId(userId);
      if (!credential && (await ports.users.getUserById(userId))?.status !== 'active') throw new AccountChangeRejected('link_unavailable');
      const consumed = await ports.links.consumePasswordResetToken(hashSecret(input.token));
      if (consumed?.userId !== userId) throw new AccountChangeRejected('link_unavailable');
      const removed: string[] = input.secondFactor === 'recovery_code' ? ['RECOVERY_CODE_USED'] : [];
      if (credential) {
        await ports.credentials.rotatePasswordHash({
          userId, passwordHash, passwordAlgorithm: 'argon2id', passwordVersion: credential.passwordVersion + 1, emailVerified: true,
        });
        removed.push('PASSWORD_REPLACED');
      } else if (!await ports.credentials.createPasswordHash({
        userId, passwordHash, passwordAlgorithm: 'argon2id', passwordVersion: 1, status: 'active', emailVerified: true,
      })) throw new AccountChangeRejected('link_unavailable');
      // A espera passou e o pedido não foi recusado nem cancelado: os métodos perdidos saem em vez de ficarem suspensos.
      const recovered = ready && await ports.requests.recover(userId);
      if (ready && !recovered) throw new AccountChangeRejected('second_factor_required');
      if (recovered) await removeLostMethods(ports, userId, removed);
      // Com o código, a pessoa provou quem é. Só com o link, a espera valia para a senha de antes: o pedido fica para quem decide.
      else await endRecovery(ports, userId, input.secondFactor !== undefined);
      const passkeyReview = recovered ? undefined : await setPasskeysAside(ports, userId, credential?.emailVerified === false, removed);
      const suspendedApiKeys = await suspendApiKeys(ports, userId, removed);
      await ports.links.revokePendingPasswordResetTokensForUser(userId);
      await recordRemoved(ports, userId, removed, recovered ? noticeFrom('second_factor_recovered', input.device) : resetNotice(passkeyReview, !credential, input.device));
      if (recovered) await notifyOwners(ports, userId, 'team_access_released');
      // A prova que a cópia restaurada pedia foi dada: a conta sai da conferência do servidor.
      if (awaitsEmailProof(credential)) await ports.audit.record({ action: 'session_validated', status: 'success', userId, reasonCode: EMAIL_PROOF_RECORDED, requestId: 'link do e-mail' });
      return { suspendedApiKeys, passkeyReview, revoked: await revokeSessions(ports, userId) };
    });
    await this.dependencies.sessions.completeUserRevocation({ userId, revoked: outcome.revoked, reasonCode: 'PASSWORD_RESET' });
    return { suspendedApiKeys: outcome.suspendedApiKeys, ...(outcome.passkeyReview ? { passkeyReview: outcome.passkeyReview } : {}) };
  }

  /** Troca com a senha atual: encerra as outras sessões, renova o refresh da atual e desliga as chaves de API que a pessoa não quis manter. */
  async changePassword(input: {
    userId: string;
    passwordHash: PasswordHash;
    /** Versão da senha que foi conferida: se outra mudança entrou antes, esta não vale. */
    verifiedPasswordVersion: number;
    session: { id: string; refreshTokenHash: string };
    /** As chaves de API que continuam ligadas; ausente: quem chamou não escolheu, nenhuma muda. */
    keepApiKeyIds?: readonly string[] | undefined;
  }): Promise<{ revokedCount: number; suspendedApiKeys: SuspendedApiKey[] }> {
    const { userId, session, keepApiKeyIds } = input;
    const { revoked, suspendedApiKeys } = await this.run(userId, async (ports) => {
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
      // Quem tem chave ou aplicativo só chega aqui depois de usá-lo (confirmação de identidade): a recuperação que outra pessoa possa ter pedido acaba.
      await cancelRequest(ports, userId);
      const suspended = keepApiKeyIds
        ? await ports.apiKeys.suspendAllCreatedBy({ userId, requestId: `password-change-${randomUUID()}`, reason: 'PASSWORD_CHANGED', keep: keepApiKeyIds }) : [];
      await recordRemoved(ports, userId, ['PASSWORD_REPLACED', ...(suspended.length > 0 ? ['API_KEYS_SUSPENDED'] : [])]);
      await ports.sessions.markRefreshRotated({
        sessionId: session.id,
        refreshTokenHash: session.refreshTokenHash,
        refreshTokenVersion: current.refreshTokenVersion + 1,
        rotatedAt: new Date().toISOString(),
      });
      return { suspendedApiKeys: suspended, revoked: await revokeSessions(ports, userId, { keepSessionId: session.id }) };
    });
    return {
      ...await this.dependencies.sessions.completeUserRevocation({ userId, revoked, keepSessionId: session.id, reasonCode: 'PASSWORD_CHANGED' }),
      suspendedApiKeys,
    };
  }

  /**
   * O provedor confirmou o e-mail. Conta pendente é ativada; se a senha era de antes da comprovação, ela, as
   * sessões, as chaves de acesso e de API e os links de recuperação deixam de valer. O segundo fator continua. Conta que espera a prova
   * depois de uma cópia restaurada é recusada: só o link do e-mail a devolve.
   */
  async confirmEmailOwnership(userId: string): Promise<User | undefined> {
    const outcome = await this.run(userId, async (ports) => {
      if (awaitsEmailProof(await ports.credentials.getByUserId(userId))) throw new AccountChangeRejected('email_proof_by_link');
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
      const removed = credential ? ['PASSWORD_REPLACED'] : [];
      const review = await setPasskeysAside(ports, userId, credential?.emailVerified === false, removed);
      if (credential || review) {
        await suspendApiKeys(ports, userId, removed);
        await recordRemoved(ports, userId, removed, resetNotice(review, false, undefined));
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
   * ativa. `notice` sai junto com a credencial; se `work` devolver um erro como valor, não há o que avisar. `work` recebe o banco preso à transação
   * (em memória, undefined). O método novo cancela a recuperação aberta: vale junto com a credencial ou nada vale.
   */
  async enrollCredential<T>(
    input: { userId: string; sessionId: string; notice: SecurityNotice },
    work: (database: DatabaseService | undefined) => Promise<T>,
  ): Promise<T> {
    return this.run(input.userId, async (ports) => {
      await assertMayEnroll(ports, input);
      const result = await work(ports.database);
      if (!(result instanceof Error)) await cancelRequest(ports, input.userId);
      return notified(ports, input.userId, input.notice, result);
    });
  }

  /** Gera códigos de recuperação novos e avisa. Se havia outros valendo, a queda deles fica no histórico. */
  async replaceRecoveryCodes<T extends { replaced: boolean }>(
    input: { userId: string; sessionId: string; device?: string },
    generate: (database: DatabaseService | undefined) => Promise<T>,
  ): Promise<T> {
    return this.run(input.userId, async (ports) => {
      await assertMayEnroll(ports, input);
      const generated = await generate(ports.database);
      await recordRemoved(ports, input.userId, generated.replaced ? ['RECOVERY_CODES_REPLACED'] : [], noticeFrom('recovery_codes_generated', input.device));
      return generated;
    });
  }

  /** Remove uma chave de acesso, nunca a última entrada da conta, e encerra as outras sessões da pessoa. */
  async removePasskey(input: { userId: string; passkeyId: string; sessionId: string; device?: string }): Promise<{ revokedCount: number }> {
    const { userId, passkeyId, sessionId } = input;
    const revoked = await this.run(userId, async (ports) => {
      await assertSessionActive(ports, input);
      const passkeys = await ports.listPasskeys(userId);
      const target = passkeys.find((passkey) => passkey.id === passkeyId);
      if (!target) throw new AccountChangeRejected('passkey_not_found');
      // Suspensa já não é entrada: sai sempre.
      const last = !target.suspendedAt && active(passkeys).length === 1;
      if (last && !await this.entersWithoutPasskey(ports, userId)) throw new AccountChangeRejected('last_sign_in_method');
      await ports.removePasskey(userId, passkeyId);
      await recordRemoved(ports, userId, ['PASSKEY_REMOVED'], noticeFrom('passkey_removed', input.device));
      return revokeSessions(ports, userId, { keepSessionId: sessionId });
    });
    return this.dependencies.sessions.completeUserRevocation({ userId, revoked, keepSessionId: sessionId, reasonCode: 'PASSKEY_REMOVED' });
  }

  /** Reativa uma chave suspensa: `save` grava quem já provou estar com o aparelho; aqui a sessão ou o bilhete é conferido de novo. */
  async reactivatePasskey<T>(input: PasskeyReviewer & { device?: string }, save: (database: DatabaseService | undefined) => Promise<T>): Promise<T> {
    const { userId } = input;
    return this.run(userId, async (ports) => {
      if ('sessionId' in input) await assertSessionActive(ports, input);
      else if (!await ports.isReviewOpen(userId, input.ticketId)) throw new AccountChangeRejected('review_unavailable');
      const saved = await save(ports.database);
      await cancelAfterProof(ports, userId);
      await ports.audit.record({ action: 'passkey_registered', status: 'success', userId, reasonCode: 'PASSKEY_REACTIVATED', ...('sessionId' in input ? { sessionId: input.sessionId } : {}) });
      await ports.notify(userId, noticeFrom('passkey_reactivated', input.device));
      return saved;
    });
  }

  /** De quem é o bilhete, se ainda vale. */
  async passkeyReviewOwner(ticket: string): Promise<{ user: User; ticketId: string } | undefined> {
    const { database, users } = this.dependencies;
    if (!await this.transactionHealth()) return undefined;
    const [row] = await database.getClient().select({ id: passkeyChallenges.id, userId: passkeyChallenges.userId }).from(passkeyChallenges)
      .where(and(eq(passkeyChallenges.challenge, hashSecret(ticket)), ...openReview())).limit(1);
    const user = row?.userId ? await users.getUserById(row.userId) : undefined;
    return row && user?.status === 'active' ? { user, ticketId: row.id } : undefined;
  }

  /**
   * Fim da revisão: as que a pessoa não reativou são removidas e o bilhete deixa de valer. De quem precisa do segundo fator, as
   * últimas ficam suspensas: o link do e-mail sozinho não apaga a prova que falta (`kept`).
   */
  async finishPasskeyReview(input: { userId: string; ticketId: string; device?: string }): Promise<{ removed: number; kept: number }> {
    const { userId } = input;
    const enforced = await this.dependencies.secondFactorEnforced?.() === true;
    return this.run(userId, async (ports) => {
      if (!await ports.isReviewOpen(userId, input.ticketId)) throw new AccountChangeRejected('review_unavailable');
      const passkeys = await ports.listPasskeys(userId);
      const kept = enforced && active(passkeys).length === 0 && !await ports.secondFactor.isEnabled(userId) && await ports.needsSecondFactor(userId) ? passkeys.length : 0;
      if (kept > 0) {
        await ports.closeReview(userId);
        return { removed: 0, kept };
      }
      const removed = await ports.removeSuspendedPasskeys(userId);
      if (removed > 0) await recordRemoved(ports, userId, ['PASSKEY_REMOVED'], noticeFrom('passkey_removed', input.device));
      return { removed, kept };
    });
  }

  /** O Google passou a entrar nesta conta: aviso à pessoa. */
  async noticeGoogleLinked(userId: string, device: string | undefined): Promise<void> {
    await this.run(userId, (ports) => ports.notify(userId, noticeFrom('google_linked', device)));
  }

  /**
   * Desligar o segundo fator corre na fila da pessoa. Quem só entra com chave de acesso não desliga: uma chave que não
   * confere a pessoa precisa dele para entrar.
   */
  async disableSecondFactor<T>(
    { userId, device }: { userId: string; device?: string },
    work: (database: DatabaseService | undefined) => Promise<T>,
  ): Promise<T> {
    return this.run(userId, async (ports) => {
      if (active(await ports.listPasskeys(userId)).length > 0 && !await this.entersWithoutPasskey(ports, userId)) {
        throw new AccountChangeRejected('last_sign_in_method');
      }
      const result = await work(ports.database);
      if (!(result instanceof Error)) await cancelRequest(ports, userId);
      return notified(ports, userId, noticeFrom('second_factor_disabled', device), result);
    });
  }

  /** Senha ativa, ou Google vinculado com a entrada pelo Google configurada neste ambiente. */
  private async entersWithoutPasskey(ports: AccountPorts, userId: string): Promise<boolean> {
    if ((await ports.credentials.getByUserId(userId))?.status === 'active') return true;
    const { config } = this.dependencies;
    return Boolean(config.get('GOOGLE_AUTH_CLIENT_ID') ?? config.get('GOOGLE_CLIENT_ID')) && ports.hasGoogleIdentity(userId);
  }

  /**
   * Criar, mudar, renovar ou religar chave de API: na fila da pessoa, a mesma de quem muda o acesso dela, com a sessão do pedido ainda
   * ativa e a permissão lida de novo ali dentro. A chave só nasce para quem administra naquele instante. `byOwner` diz se é o dono da empresa.
   */
  async changeApiKeys<T>(
    input: { actorId: string; sessionId?: string | undefined; tenantId: string; companyId: string },
    work: (apiKeys: DeveloperApiKeyService, byOwner: boolean) => Promise<T>,
  ): Promise<T> {
    const { actorId, sessionId, tenantId, companyId } = input;
    return this.run(actorId, async (ports) => {
      if (sessionId) await assertSessionActive(ports, { userId: actorId, sessionId });
      const target = { resource: 'settings', action: 'edit' } as const;
      const access = await currentAccess(ports, this.dependencies.access, { actorId, tenantId, companyId });
      const decision = access ? decideAccess(actorId, access, target) : { allowed: false as const, code: 'ACCESS_ACTION_DENIED' as const };
      if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, target));
      return work(ports.apiKeys, access?.isOwner === true);
    });
  }

  /**
   * Quem não reconhece ou perdeu o segundo fator, os códigos ou a chave de acesso: registra o pedido (um aberto por
   * pessoa) e avisa a pessoa e todos os donos. Não libera nada. Depois de uma recusa há um intervalo até o próximo. Com `wait` (quem chama
   * já conferiu o link do e-mail e a senha atual), a própria pessoa conclui depois da espera; a resposta é a hora em que ela acaba. Com
   * todas as chaves suspensas, a senha nasceu de um link do mesmo e-mail e não prova mais nada: o pedido fica para quem decide. Também fica
   * depois de uma recusa "não é a pessoa da conta", até ela provar o segundo fator ou alguém liberar.
   */
  async requestSecondFactorReview(input: NewSecondFactorRequest): Promise<Date | undefined> {
    const { userId } = input;
    return this.run(userId, async (ports) => {
      if (!await newestMethodAt(ports, userId)) throw new AccountChangeRejected('request_unavailable');
      // Um pedido que a pessoa já respondeu com o código não segura o novo.
      const lastUsedAt = await ports.secondFactor.lastUsedAt(userId);
      if (lastUsedAt) await cancelRequest(ports, userId, lastUsedAt);
      const wait = input.wait === true && (await ports.secondFactor.isEnabled(userId) || active(await ports.listPasskeys(userId)).length > 0);
      const opening = await ports.requests.open({ ...input, wait });
      if (opening === 'recently_refused') throw new AccountChangeRejected('request_recently_refused');
      const waitUntil = await ports.requests.waitingUntil(userId);
      if (opening === 'already_open') return waitUntil;
      await ports.audit.record({ action: 'second_factor_request', status: 'success', userId, reasonCode: 'SECOND_FACTOR_REQUEST_OPENED' });
      await ports.notify(userId, waitUntil ? { event: 'recovery_wait_started' } : undefined);
      await notifyOwners(ports, userId, 'team_recovery_requested');
      return waitUntil;
    });
  }

  /** A espera do pedido aberto já passou? Então o link novo do e-mail redefine a senha sem o código. */
  async recoveryIsReady(userId: string): Promise<boolean> {
    const readyAt = await (await this.requests()).waitingUntil(userId);
    return readyAt !== undefined && readyAt.getTime() <= Date.now();
  }

  /** A pessoa usou a chave de acesso ou um código: o pedido aberto deixa de valer. */
  async cancelSecondFactorRequest(userId: string): Promise<boolean> {
    return this.run(userId, (ports) => cancelAfterProof(ports, userId));
  }

  /**
   * "Não fui eu", na tela. Com a prova do segundo fator, cancela. Sem ela, quem só sabe a senha não tira a pessoa da fila: o pedido deixa de
   * concluir sozinho e espera o dono ou a administração master.
   */
  async stopOwnRecovery(userId: string, proven: boolean): Promise<'cancelled' | 'awaiting_decision' | 'unchanged'> {
    return this.run(userId, (ports) => endRecovery(ports, userId, proven));
  }

  /** Recuperação em andamento desta pessoa, para ela ver em toda entrada. */
  async openSecondFactorRequest(userId: string): Promise<OwnSecondFactorRequest | undefined> {
    return (await this.requests()).openOf(userId);
  }

  async listSecondFactorRequests(platformActorId: string, page = { limit: 50, offset: 0 }): Promise<OpenSecondFactorRequest[]> {
    return this.withContacts(await (await this.requests()).listOpen(platformActorId, page));
  }

  /** Pedidos das pessoas que estão inteiramente nas empresas deste dono; para quem não é dono, nenhum. */
  async listTeamSecondFactorRequests(ownerId: string): Promise<OpenSecondFactorRequest[]> {
    return this.withContacts(await (await this.requests()).listTeamOpen(ownerId));
  }

  private async withContacts(requests: SecondFactorRequest[]): Promise<OpenSecondFactorRequest[]> {
    const { users, credentials } = this.dependencies;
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
   * Decisão da administração master ou do dono da empresa (`ownerId`), nunca sobre o próprio pedido. Liberar desliga o segundo fator e aposenta também
   * a senha, as chaves de acesso e de API e as sessões: a pessoa volta pela recuperação do e-mail ou pelo Google. Se
   * algum desses métodos nasceu depois do pedido, o pedido não vale para ele. Se a pessoa usou um código depois do pedido,
   * ela controla o segundo fator: o pedido é cancelado aqui, mesmo que o cancelamento na entrada não tenha sido gravado.
   */
  async resolveSecondFactorRequest(input: { id: string } & ({ platformActorId: string } | { ownerId: string }) & SecondFactorRequestResolution): Promise<void> {
    const requests = await this.requests();
    const request = 'ownerId' in input
      ? (await requests.listTeamOpen(input.ownerId)).find((item) => item.id === input.id)
      : await requests.findOpen(input.platformActorId, input.id);
    if (!request) throw new AccountChangeRejected('request_unavailable');
    const { userId } = request;
    if (userId === ('ownerId' in input ? input.ownerId : input.platformActorId)) throw new AccountChangeRejected('own_request');
    const release = input.decision === 'release';
    const outcome = await this.run(userId, async (ports) => {
      if (release) {
        const newest = await newestMethodAt(ports, userId);
        if (!newest || newest.getTime() > Date.parse(request.createdAt)) throw new AccountChangeRejected('request_outdated');
        const lastUsedAt = await ports.secondFactor.lastUsedAt(userId);
        if (lastUsedAt && lastUsedAt.getTime() > Date.parse(request.createdAt)) {
          await cancelRequest(ports, userId, lastUsedAt);
          return 'answered' as const;
        }
      }
      if (!await ('ownerId' in input ? ports.requests.closeAsOwner(input) : ports.requests.close(input))) throw new AccountChangeRejected('request_unavailable');
      await ports.audit.record({
        action: 'second_factor_request', status: release ? 'success' : 'denied', userId,
        reasonCode: release ? 'SECOND_FACTOR_REQUEST_RELEASED' : 'SECOND_FACTOR_REQUEST_REFUSED',
      });
      if (!release) {
        await ports.notify(userId);
        return undefined;
      }
      await ports.endSecondFactorGrace(userId);
      await notifyOwners(ports, userId, 'team_access_released');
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
      await ports.endSecondFactorGrace(userId);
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
      const recoveryCodes = new PostgresAccountRecoveryCodesRepository(bound);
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
          newestMethodAt: async (id) => newestMethod(await totp.find(id), await recoveryCodes.find(id)),
          lastUsedAt: async (id) => latest([(await totp.find(id))?.lastUsedAt, (await recoveryCodes.find(id))?.lastUsedAt]),
          reset: async (id) => {
            await totp.remove(id);
            await recoveryCodes.remove(id);
          },
          cancelPendingLogins: (id) => totp.cancelChallenges(id),
        },
        requests: new PostgresSecondFactorRequestRepository(bound),
        removePasskeys: async (id) => {
          await transaction.delete(passkeyChallenges).where(eq(passkeyChallenges.userId, id));
          return (await transaction.delete(userPasskeys).where(eq(userPasskeys.userId, id)).returning({ id: userPasskeys.id })).length > 0;
        },
        // Os desafios em andamento caem junto: nenhum foi pedido já sem esta chave.
        removePasskey: async (id, passkeyId) => {
          await transaction.delete(passkeyChallenges).where(eq(passkeyChallenges.userId, id));
          await transaction.delete(userPasskeys).where(and(eq(userPasskeys.userId, id), eq(userPasskeys.id, passkeyId)));
        },
        listPasskeys: (id) => transaction.select({ id: userPasskeys.id, createdAt: userPasskeys.createdAt, suspendedAt: userPasskeys.suspendedAt }).from(userPasskeys).where(eq(userPasskeys.userId, id)),
        suspendPasskeys: async (id) => {
          await transaction.delete(passkeyChallenges).where(eq(passkeyChallenges.userId, id));
          const passkeys = await transaction.update(userPasskeys).set({ suspendedAt: sql`COALESCE(${userPasskeys.suspendedAt}, now())` }).where(eq(userPasskeys.userId, id)).returning();
          if (passkeys.length === 0) return undefined;
          const ticket = randomBytes(32).toString('base64url');
          const expiresAt = new Date(Date.now() + REVIEW_TTL_MS);
          await transaction.insert(passkeyChallenges).values({ id: randomUUID(), userId: id, challenge: hashSecret(ticket), purpose: 'reactivation_ticket', expiresAt });
          return { ticket, expiresAt: expiresAt.toISOString(), passkeys: passkeys.map(publicPasskey) };
        },
        removeSuspendedPasskeys: async (id) => {
          await transaction.delete(passkeyChallenges).where(eq(passkeyChallenges.userId, id));
          return (await transaction.delete(userPasskeys).where(and(eq(userPasskeys.userId, id), isNotNull(userPasskeys.suspendedAt))).returning({ id: userPasskeys.id })).length;
        },
        isReviewOpen: async (id, ticketId) => (
          await transaction.select({ id: passkeyChallenges.id }).from(passkeyChallenges)
            .where(and(eq(passkeyChallenges.id, ticketId), eq(passkeyChallenges.userId, id), ...openReview())).limit(1)
        ).length > 0,
        closeReview: async (id) => {
          await transaction.delete(passkeyChallenges).where(eq(passkeyChallenges.userId, id));
        },
        needsSecondFactor: async (id) => {
          const result = await transaction.execute(sql`SELECT public.second_factor_required(${id}) AS required`);
          return (result.rows as Array<{ required: boolean }>)[0]?.required === true;
        },
        endSecondFactorGrace: async (id) => {
          await transaction.execute(sql`SELECT public.second_factor_end_grace(${id}::uuid)`);
        },
        ownersOf: async (id) => {
          const result = await transaction.execute(sql`SELECT user_id FROM public.second_factor_owner_ids(${id})`);
          return (result.rows as Array<{ user_id: string }>).map((row) => row.user_id);
        },
        hasGoogleIdentity: (id) => bound.withCredentialUserId(id, async (scoped) => (
          await scoped.select({ id: googleAuthIdentities.id }).from(googleAuthIdentities).where(eq(googleAuthIdentities.userId, id)).limit(1)
        ).length > 0),
        notify: async (id, notice) => {
          const user = await users.getUserById(id);
          if (!user) return;
          await transaction.insert(authPasswordResetRequestOutbox).values({
            id: randomUUID(), recipientEmail: user.email, deliveryKind: 'security_notice', expiresAt: new Date(Date.now() + NOTICE_TTL_MS),
            noticeEvent: notice?.event ?? null, noticeDevice: notice?.device?.slice(0, 80) || null,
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
      requests: secondFactorRequests, notify: async () => undefined, lock: async () => undefined,
      // Chave de acesso e identidade Google só existem no banco.
      removePasskeys: async () => false, removePasskey: async () => undefined, listPasskeys: async () => [],
      suspendPasskeys: async () => undefined, removeSuspendedPasskeys: async () => 0, isReviewOpen: async () => false, closeReview: async () => undefined, hasGoogleIdentity: async () => false,
      // O prazo e quem é dono de quem também.
      needsSecondFactor: async () => false, endSecondFactorGrace: async () => undefined, ownersOf: async () => [],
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

async function assertMayEnroll(ports: AccountPorts, input: { userId: string; sessionId: string }): Promise<void> {
  if ((await ports.credentials.getByUserId(input.userId))?.emailVerified === false) throw new AccountChangeRejected('email_unproven');
  await assertSessionActive(ports, input);
}

async function assertSessionActive(ports: AccountPorts, input: { userId: string; sessionId: string }): Promise<void> {
  const sessions = await ports.sessions.listActiveSessionsByUser(input.userId);
  if (!sessions.some((session) => session.id === input.sessionId)) throw new AccountChangeRejected('session_ended');
}

/** Quando nasceu o método forte mais novo da pessoa: segundo fator, códigos de recuperação ou chave de acesso. */
async function newestMethodAt(ports: AccountPorts, userId: string): Promise<Date | undefined> {
  const dates = [await ports.secondFactor.newestMethodAt(userId), ...(await ports.listPasskeys(userId)).map((passkey) => passkey.createdAt)];
  return latest(dates);
}

/** `before`: só o pedido feito antes dessa hora. */
async function cancelRequest(ports: AccountPorts, userId: string, before?: Date): Promise<boolean> {
  if (!await ports.requests.cancelOpen(userId, before)) return false;
  await ports.audit.record({ action: 'second_factor_request', status: 'success', userId, reasonCode: 'SECOND_FACTOR_REQUEST_CANCELLED' });
  await ports.notify(userId, { event: 'recovery_cancelled' });
  await notifyOwners(ports, userId, 'team_recovery_cancelled');
  return true;
}

/** A pessoa provou o segundo fator: além de cancelar, uma recusa "não é a pessoa da conta" deixa de segurar os pedidos seguintes. */
async function cancelAfterProof(ports: AccountPorts, userId: string): Promise<boolean> {
  await ports.requests.trust(userId);
  return cancelRequest(ports, userId);
}

/** Encerra a recuperação aberta, se houve prova do segundo fator; sem prova, tira só a conclusão automática. */
async function endRecovery(ports: AccountPorts, userId: string, proven: boolean): Promise<'cancelled' | 'awaiting_decision' | 'unchanged'> {
  if (proven) return await cancelAfterProof(ports, userId) ? 'cancelled' : 'unchanged';
  if (!await ports.requests.contestWait(userId)) return 'unchanged';
  await ports.audit.record({ action: 'second_factor_request', status: 'success', userId, reasonCode: 'SECOND_FACTOR_REQUEST_CONTESTED' });
  await ports.notify(userId, { event: 'recovery_contested' });
  await notifyOwners(ports, userId, 'team_recovery_contested');
  return 'awaiting_decision';
}

/** Sem senha e com o e-mail por provar: só a cópia restaurada deixa a conta assim (privacy/retention/restored-access.ts). */
const awaitsEmailProof = (credential: Pick<UserCredential, 'status' | 'emailVerified'> | undefined): boolean => credential?.status === 'revoked' && !credential.emailVerified;

/** Segundo fator, senha, chaves de acesso, chaves de API, links de recuperação e sessões: tudo cai junto. */
async function retireAccess(ports: AccountPorts, userId: string): Promise<AuthSession[]> {
  const removed: string[] = [];
  if (await ports.secondFactor.isEnabled(userId)) removed.push('SECOND_FACTOR_RELEASED');
  await ports.secondFactor.reset(userId);
  const credential = await ports.credentials.getByUserId(userId);
  // Quem ainda espera a prova do e-mail não tem senha para tirar, e continua esperando.
  if (credential && !awaitsEmailProof(credential)) {
    await ports.credentials.retirePassword(userId);
    removed.push('PASSWORD_RETIRED');
  }
  if (await ports.removePasskeys(userId)) removed.push('PASSKEYS_RETIRED');
  await suspendApiKeys(ports, userId, removed);
  await ports.links.revokePendingPasswordResetTokensForUser(userId);
  await recordRemoved(ports, userId, removed);
  return revokeSessions(ports, userId);
}

/** Conta recuperada depois da espera: aplicativo, códigos e chaves de acesso saem, e o prazo acaba. */
async function removeLostMethods(ports: AccountPorts, userId: string, removed: string[]): Promise<void> {
  await ports.secondFactor.reset(userId);
  removed.push('SECOND_FACTOR_RELEASED');
  if (await ports.removePasskeys(userId)) removed.push('PASSKEYS_RETIRED');
  await ports.endSecondFactorGrace(userId);
}

async function notifyOwners(ports: AccountPorts, userId: string, event: SecurityNotice['event']): Promise<void> {
  for (const ownerId of await ports.ownersOf(userId)) await ports.notify(ownerId, { event });
}

async function suspendApiKeys(ports: AccountPorts, userId: string, removed: string[]): Promise<SuspendedApiKey[]> {
  const suspended = await ports.apiKeys.suspendAllCreatedBy({ userId, requestId: `account-recovery-${randomUUID()}`, reason: 'ACCOUNT_RECOVERY' });
  if (suspended.length > 0) removed.push('API_KEYS_SUSPENDED');
  return suspended;
}

/** Credencial que deixou de valer: auditoria que a pessoa vê e aviso por e-mail. `notice` diz também o que nasceu. */
async function recordRemoved(ports: AccountPorts, userId: string, reasonCodes: string[], notice?: SecurityNotice): Promise<void> {
  if (reasonCodes.length === 0 && !notice) return;
  for (const reasonCode of reasonCodes) await ports.audit.record({ action: 'credential_removed', status: 'success', userId, reasonCode });
  await ports.notify(userId, notice);
}

const active = <T extends { suspendedAt: Date | null }>(passkeys: T[]): T[] => passkeys.filter((passkey) => !passkey.suspendedAt);

const openReview = () => [eq(passkeyChallenges.purpose, 'reactivation_ticket'), isNull(passkeyChallenges.consumedAt), gt(passkeyChallenges.expiresAt, new Date())];

export function noticeFrom(event: SecurityNotice['event'], device: string | undefined): SecurityNotice {
  return device ? { event, device } : { event };
}

function resetNotice(review: PasskeyReview | undefined, created: boolean, device: string | undefined): SecurityNotice | undefined {
  if (review) return noticeFrom('passkeys_suspended', device);
  return created ? noticeFrom('password_created', device) : undefined;
}

async function notified<T>(ports: AccountPorts, userId: string, notice: SecurityNotice, result: T): Promise<T> {
  if (!(result instanceof Error)) await ports.notify(userId, notice);
  return result;
}

/** Senha redefinida pelo e-mail: chave de antes da comprovação sai; as outras ficam suspensas até a pessoa rever. */
async function setPasskeysAside(ports: AccountPorts, userId: string, beforeEmailProof: boolean, removed: string[]): Promise<PasskeyReview | undefined> {
  if (beforeEmailProof) {
    if (await ports.removePasskeys(userId)) removed.push('PASSKEYS_BEFORE_EMAIL_PROOF');
    return undefined;
  }
  const review = await ports.suspendPasskeys(userId);
  if (review) removed.push('PASSKEYS_SUSPENDED');
  return review;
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
