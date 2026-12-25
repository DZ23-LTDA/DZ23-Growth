import { eq, sql } from 'drizzle-orm';

import { DrizzleAccountFlowPersistenceClient } from '../account-flows/account-flow.database-client.js';
import { DrizzleAccountFlowRepository } from '../account-flows/account-flow.persistence.js';
import { hashSecret } from '../account-flows/account-flow.service.js';
import { DrizzleCredentialPersistenceClient } from '../credentials/credential.database-client.js';
import { DrizzleCredentialRepository } from '../credentials/credential.persistence.js';
import { passkeyChallenges, userPasskeys } from '../passkeys/passkey.schema.js';
import { DrizzleSessionPersistenceClient } from '../sessions/session.database-client.js';
import { DrizzleSessionRepository } from '../sessions/session.persistence.js';
import { PostgresTotpRepository } from '../totp/totp.repository.js';
import { databaseInTransaction } from '../../database/transaction/database-in-transaction.js';
import { MembershipRepositoryFactory, MembershipService } from '../../membership/index.js';
import { createTenantContext } from '../../tenant/index.js';
import { DrizzleUserPersistenceClient, DrizzleUserRepository, UsersService } from '../../users/index.js';

import type { AccountFlowRepository } from '../account-flows/account-flow.types.js';
import type { AccountFlowService } from '../account-flows/account-flow.service.js';
import type { CredentialRepository, CredentialsService } from '../credentials/index.js';
import type { PasswordHash } from '../password/index.js';
import type { AuthSession, SessionRepository, SessionsService } from '../sessions/index.js';
import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { User } from '../../users/index.js';

/*
 * Mudanças de senha e de posse da conta. Um lugar só para as regras que convite, recuperação, troca de
 * senha, entrada com Google e cadastro pela contratação têm em comum:
 *
 * - tudo de uma pessoa corre em fila (trava por pessoa) e numa transação só: link usado, senha, ativação,
 *   vínculo e encerramento das sessões valem juntos ou não valem;
 * - o convite só cria senha de conta que nunca teve uma, e essa conta fica com o e-mail não comprovado;
 * - quando o e-mail é comprovado (Google, link de recuperação), o que foi criado antes disso cai.
 *
 * Sem banco (testes e desenvolvimento) a fila é em memória e as etapas correm em ordem, sem desfazer.
 */

export type AccountChangeRejection =
  | 'link_unavailable'
  | 'account_exists'
  | 'user_unavailable'
  | 'password_changed'
  | 'session_ended'
  | 'company_membership_not_found'
  | 'company_membership_inactive'
  | 'membership_unavailable';

export class AccountChangeRejected extends Error {
  constructor(readonly reason: AccountChangeRejection) {
    super(`ACCOUNT_CHANGE_REJECTED:${reason}`);
    this.name = 'AccountChangeRejected';
  }
}

export type AccountChangeDependencies = {
  config: ConfigService;
  database: DatabaseService;
  users: UsersService;
  credentials: CredentialsService;
  sessions: SessionsService;
  membership: MembershipService;
  accountFlows: AccountFlowService;
  /** Verificação em duas etapas quando não há banco: tirar da pessoa e encerrar os logins que esperam o código. */
  resetSecondFactor(userId: string): Promise<void>;
  cancelPendingLogins(userId: string): Promise<void>;
};

export type InvitationTarget = { tenantId: string; companyId: string; userId: string };

type AccountPorts = {
  credentials: CredentialRepository;
  sessions: Pick<SessionRepository, 'listActiveSessionsByUser' | 'revokeSession' | 'markRefreshRotated'>;
  users: Pick<UsersService, 'getUserById' | 'activatePendingUser'>;
  membership: Pick<MembershipService, 'activateInvitedMemberships'>;
  links: Pick<AccountFlowRepository, 'acceptTeamInvitation' | 'consumePasswordResetToken' | 'revokePendingPasswordResetTokensForUser'>;
  resetSecondFactor(userId: string): Promise<void>;
  cancelPendingLogins(userId: string): Promise<void>;
  /** Banco preso à transação; ausente em memória. */
  database?: DatabaseService;
};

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

  /** Recuperação por link do e-mail: usa o link, grava a senha e encerra todas as sessões. */
  async resetPassword(input: { token: string; userId: string; passwordHash: PasswordHash }): Promise<void> {
    const { userId } = input;
    const revoked = await this.run(userId, async (ports) => {
      const consumed = await ports.links.consumePasswordResetToken(hashSecret(input.token));
      const credential = await ports.credentials.getByUserId(userId);
      if (consumed?.userId !== userId || !credential) throw new AccountChangeRejected('link_unavailable');
      await ports.credentials.rotatePasswordHash({
        userId,
        passwordHash: input.passwordHash,
        passwordAlgorithm: 'argon2id',
        passwordVersion: credential.passwordVersion + 1,
        emailVerified: true,
      });
      if (!credential.emailVerified) await ports.resetSecondFactor(userId);
      await ports.links.revokePendingPasswordResetTokensForUser(userId);
      return revokeSessions(ports, userId);
    });
    await this.dependencies.sessions.completeUserRevocation({ userId, revoked, reasonCode: 'PASSWORD_RESET' });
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
      await ports.sessions.markRefreshRotated({
        sessionId: session.id,
        refreshTokenHash: session.refreshTokenHash,
        refreshTokenVersion: current.refreshTokenVersion + 1,
        rotatedAt: new Date().toISOString(),
      });
      return revokeSessions(ports, userId, session.id);
    });
    return this.dependencies.sessions.completeUserRevocation({
      userId, revoked, keepSessionId: session.id, reasonCode: 'PASSWORD_CHANGED',
    });
  }

  /**
   * O provedor confirmou o e-mail. Conta pendente é ativada; se a senha era de antes da comprovação, ela,
   * as sessões, as chaves de acesso, o segundo fator e os links de recuperação deixam de valer.
   */
  async confirmEmailOwnership(userId: string): Promise<User | undefined> {
    const outcome = await this.run(userId, async (ports) => {
      const user = await ports.users.activatePendingUser(userId);
      const credential = user ? await ports.credentials.getByUserId(userId) : undefined;
      if (!credential || credential.emailVerified) return { user, revoked: undefined };
      await ports.credentials.retirePassword(userId);
      await ports.resetSecondFactor(userId);
      await ports.links.revokePendingPasswordResetTokensForUser(userId);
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
      if (credential && !credential.emailVerified) await ports.resetSecondFactor(userId);
      await ports.links.revokePendingPasswordResetTokensForUser(userId);
      return revokeSessions(ports, userId);
    });
    await this.dependencies.sessions.completeUserRevocation({ userId, revoked, reasonCode: 'PASSWORD_RESET' });
  }

  private async run<T>(userId: string, work: (ports: AccountPorts) => Promise<T>): Promise<T> {
    const { config, database } = this.dependencies;
    const health = await database.health().catch(() => undefined);
    if (health?.status !== 'connected') return this.inMemory(userId, work);

    return database.getClient().transaction(async (transaction) => {
      await transaction.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`dz23:account:${userId}`}, 0))`);
      const bound = databaseInTransaction(database, transaction, health);
      return work({
        credentials: new DrizzleCredentialRepository(new DrizzleCredentialPersistenceClient(bound)),
        sessions: new DrizzleSessionRepository(new DrizzleSessionPersistenceClient(bound)),
        users: new UsersService(new DrizzleUserRepository(new DrizzleUserPersistenceClient(bound))),
        membership: new MembershipService(new MembershipRepositoryFactory(config, bound)),
        links: new DrizzleAccountFlowRepository(new DrizzleAccountFlowPersistenceClient(bound)),
        resetSecondFactor: async (id) => {
          await new PostgresTotpRepository(bound).remove(id);
          await transaction.delete(passkeyChallenges).where(eq(passkeyChallenges.userId, id));
          await transaction.delete(userPasskeys).where(eq(userPasskeys.userId, id));
        },
        cancelPendingLogins: (id) => new PostgresTotpRepository(bound).cancelChallenges(id),
        database: bound,
      });
    });
  }

  private async inMemory<T>(userId: string, work: (ports: AccountPorts) => Promise<T>): Promise<T> {
    const { credentials, sessions, users, membership, accountFlows, resetSecondFactor, cancelPendingLogins } = this.dependencies;
    const queue = queues.get(credentials) ?? new Map<string, Promise<unknown>>();
    queues.set(credentials, queue);
    const turn = (queue.get(userId) ?? Promise.resolve()).then(async () => work({
      credentials, sessions, users, membership, links: await accountFlows.repository(), resetSecondFactor, cancelPendingLogins,
    }));
    const settled = turn.catch(() => undefined);
    queue.set(userId, settled);
    try {
      return await turn;
    } finally {
      if (queue.get(userId) === settled) queue.delete(userId);
    }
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

async function revokeSessions(ports: AccountPorts, userId: string, keepSessionId?: string): Promise<AuthSession[]> {
  await ports.cancelPendingLogins(userId);
  const revokedAt = new Date().toISOString();
  const revoked: AuthSession[] = [];
  for (const session of await ports.sessions.listActiveSessionsByUser(userId)) {
    if (session.id === keepSessionId) continue;
    const ended = await ports.sessions.revokeSession({ sessionId: session.id, revokedAt });
    if (ended) revoked.push(ended);
  }
  return revoked;
}
