import { createHash } from 'node:crypto';

import { keepSessionIf } from './keep-session-if.js';

import type {
  AuthSession,
  CreateSessionInput,
  RefreshTokenReuseDetectionResult,
  RefreshTokenRotationInput,
  RefreshTokenRotationResult,
  RevokeAllUserSessionsInput,
  RevokeAllUserSessionsResult,
  RevokeOtherUserSessionsInput,
  RevokeSessionInput,
  SessionCleanupInput,
  SessionCleanupResult,
  SessionRepository,
  SessionValidationResult,
  SwitchSessionInput,
  SwitchSessionIssuer,
  SwitchSessionResult,
  UpdateSessionMetadataInput,
} from './session.types.js';
import {
  defaultSessionRetentionPolicy,
  validateSessionRetentionPolicy,
} from './session-retention.policy.js';
import type { AuthSessionAuditRepository } from '../session-audit/index.js';
import type {
  SessionHealthStatus,
  SessionRepositoryFactory,
} from './session.factory.js';

/** F1-FIX7 item 6: onde vai o erro da auditoria gravada depois do COMMIT. */
export type SessionsServiceLogger = {
  error: (bindings: Record<string, unknown>, message: string) => void;
};

/**
 * Sem logger injetado: uma linha JSON no stderr, só com a ação, o código e o tipo do erro (sem a
 * mensagem crua, que pode trazer SQL ou parâmetros).
 */
const stderrLogger: SessionsServiceLogger = {
  error: (bindings, message) => {
    process.stderr.write(`${JSON.stringify({ level: 50, time: Date.now(), msg: message, ...bindings })}
`);
  },
};

export class SessionsService implements SessionRepository {
  private resolvedRepository?: SessionRepository;

  constructor(
    private readonly source: SessionRepository | SessionRepositoryFactory,
    private readonly audit?: AuthSessionAuditRepository,
    private readonly logger: SessionsServiceLogger = stderrLogger,
  ) {}

  /** `options.reasonCode` só vai para a auditoria (ex.: SESSION_COMPANY_SWITCH, F1-E1). */
  async createSession(input: CreateSessionInput, options: { reasonCode?: string } = {}): Promise<AuthSession> {
    const repository = await this.repository();
    const session = await repository.createSession(input);
    return keepSessionIf(repository, session.id, async () => {
      await this.recordAudit({
        action: 'session_created',
        status: 'success',
        session,
        ...(options.reasonCode ? { reasonCode: options.reasonCode } : {}),
      });
      return session;
    });
  }

  async getSessionById(sessionId: string): Promise<AuthSession | undefined> {
    return (await this.repository()).getSessionById(sessionId);
  }

  async getRefreshTokenHash(sessionId: string): Promise<string | undefined> {
    return (await this.repository()).getRefreshTokenHash(sessionId);
  }

  async getPreviousRefreshTokenHash(sessionId: string): Promise<string | undefined> {
    return (await this.repository()).getPreviousRefreshTokenHash(sessionId);
  }

  async revokeSession(input: RevokeSessionInput, options: { reasonCode?: string } = {}): Promise<AuthSession | undefined> {
    const session = await (await this.repository()).revokeSession(input);
    // F1-FIX1: revogação condicional que não achou a sessão ativa com o refresh esperado.
    const reasonCode = session
      ? options.reasonCode
      : input.expectedRefreshTokenHash !== undefined ? 'SESSION_REVOKE_CONFLICT' : 'SESSION_NOT_FOUND';
    await this.recordAudit({
      action: 'session_revoked',
      status: session ? 'success' : 'failed',
      ...(session ? { session } : {}),
      sessionId: input.sessionId,
      ...(reasonCode ? { reasonCode } : {}),
    });

    return session;
  }

  /**
   * F1-FIX3 item 5: revoga a atual e cria a nova numa transação só (no repositório). A auditoria é
   * gravada depois da confirmação, com o mesmo formato da troca da E1 (saída na origem, entrada no
   * destino); revogação condicional perdida vira SESSION_REVOKE_CONFLICT.
   */
  async switchSession<T>(
    input: SwitchSessionInput,
    issue: SwitchSessionIssuer<T>,
    options: { reasonCode?: string } = {},
  ): Promise<SwitchSessionResult<T> | undefined> {
    const result = await (await this.repository()).switchSession(input, issue);
    if (!result) {
      await this.recordAudit({
        action: 'session_revoked',
        status: 'failed',
        sessionId: input.revoke.sessionId,
        reasonCode: 'SESSION_REVOKE_CONFLICT',
      });
      return undefined;
    }
    const reason = options.reasonCode ? { reasonCode: options.reasonCode } : {};
    // F1-FIX7 item 6: a troca já foi confirmada (e a trilha `session.company.switch` gravada dentro
    // da transação). Falha na auditoria da sessão vai para o log; o cliente recebe os tokens novos.
    await this.recordAuditAfterCommit({ action: 'session_revoked', status: 'success', session: result.revoked, ...reason });
    await this.recordAuditAfterCommit({ action: 'session_created', status: 'success', session: result.session, ...reason });
    return result;
  }

  private async recordAuditAfterCommit(input: Parameters<SessionsService['recordAudit']>[0]): Promise<void> {
    try {
      await this.recordAudit(input);
    } catch (error) {
      this.logger.error({
        action: input.action,
        sessionId: input.session?.id ?? input.sessionId,
        errorName: error instanceof Error ? error.name : typeof error,
        ...(error && typeof error === 'object' && 'code' in error ? { errorCode: String((error as { code: unknown }).code) } : {}),
      }, 'auditoria da sessão falhou depois da troca confirmada');
    }
  }

  async updateSessionMetadata(input: UpdateSessionMetadataInput): Promise<AuthSession | undefined> {
    const session = await (await this.repository()).updateSessionMetadata(input);
    await this.recordAudit({
      action: 'session_device_renamed',
      status: session ? 'success' : 'failed',
      ...(session ? { session } : {}),
      sessionId: input.sessionId,
      ...(!session ? { reasonCode: 'SESSION_NOT_FOUND' } : {}),
    });

    return session;
  }

  async revokeAllUserSessions(input: string | RevokeAllUserSessionsInput): Promise<RevokeAllUserSessionsResult> {
    const userId = typeof input === 'string' ? input : input.userId;
    const revokedAt = typeof input === 'string'
      ? new Date().toISOString()
      : input.revokedAt ?? new Date().toISOString();
    const repository = await this.repository();
    const sessions = await repository.listActiveSessionsByUser(userId);
    await this.audit?.record({
      action: 'session_revoke_all_requested',
      status: 'success',
      userId,
      createdAt: revokedAt,
      ...(typeof input !== 'string' && input.reasonCode ? { reasonCode: input.reasonCode } : {}),
    });

    const revoked = await Promise.all(sessions.map(async (session) => (
      repository.revokeSession({ sessionId: session.id, revokedAt })
    ))).then((items) => items.filter((session): session is AuthSession => Boolean(session)));

    for (const session of revoked) {
      await this.recordAudit({
        action: 'session_revoked',
        status: 'success',
        session,
        ...(typeof input !== 'string' && input.reasonCode ? { reasonCode: input.reasonCode } : {}),
      });
    }

    return {
      userId,
      revokedCount: revoked.length,
      revokedSessionIds: revoked.map((session) => session.id),
    };
  }

  /**
   * Depois de uma mudança de senha já confirmada: grava a auditoria das sessões encerradas na transação e
   * encerra as que nasceram enquanto ela corria. A senha já vale, então falha aqui vai para o log.
   */
  async completeUserRevocation(input: {
    userId: string;
    /** Só as sessões deste inquilino. */
    tenantId?: string;
    revoked: AuthSession[];
    keepSessionId?: string;
    reasonCode: string;
  }): Promise<{ revokedCount: number }> {
    const { userId, reasonCode } = input;
    await this.recordAuditAfterCommit({
      action: 'session_revoke_all_requested', status: 'success', userId, reasonCode,
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
      ...(input.keepSessionId ? { sessionId: input.keepSessionId } : {}),
    });
    for (const session of input.revoked) {
      await this.recordAuditAfterCommit({ action: 'session_revoked', status: 'success', session, reasonCode });
    }
    let late = 0;
    try {
      const repository = await this.repository();
      for (const session of await repository.listActiveSessionsByUser(userId, input.tenantId)) {
        if (session.id === input.keepSessionId || (input.tenantId && session.tenantId !== input.tenantId)) continue;
        const ended = await repository.revokeSession({ sessionId: session.id });
        if (!ended) continue;
        late += 1;
        await this.recordAuditAfterCommit({ action: 'session_revoked', status: 'success', session: ended, reasonCode });
      }
    } catch (error) {
      this.logger.error({ userId, errorName: error instanceof Error ? error.name : typeof error }, 'segunda passada das sessões falhou depois da mudança de senha');
    }
    return { revokedCount: input.revoked.length + late };
  }

  async revokeOtherUserSessions(input: RevokeOtherUserSessionsInput): Promise<RevokeAllUserSessionsResult> {
    const revokedAt = input.revokedAt ?? new Date().toISOString();
    const repository = await this.repository();
    const sessions = (await repository.listActiveSessionsByUser(input.userId, input.tenantId))
      .filter((session) => (
        session.id !== input.currentSessionId
        && (!input.tenantId || session.tenantId === input.tenantId)
      ));
    await this.audit?.record({
      action: 'session_revoke_all_requested',
      status: 'success',
      userId: input.userId,
      sessionId: input.currentSessionId,
      createdAt: revokedAt,
      reasonCode: input.reasonCode ?? 'USER_REVOKED_OTHER_SESSIONS',
    });
    const revoked = await Promise.all(sessions.map((session) =>
      repository.revokeSession({ sessionId: session.id, revokedAt }),
    )).then((items) => items.filter((session): session is AuthSession => Boolean(session)));
    for (const session of revoked) {
      await this.recordAudit({
        action: 'session_revoked',
        status: 'success',
        session,
        reasonCode: input.reasonCode ?? 'USER_REVOKED_OTHER_SESSIONS',
      });
    }
    return {
      userId: input.userId,
      revokedCount: revoked.length,
      revokedSessionIds: revoked.map((session) => session.id),
    };
  }

  async markRefreshRotated(input: {
    sessionId: string;
    refreshTokenHash?: string;
    expectedRefreshTokenHash?: string;
    refreshTokenVersion?: number;
    rotatedAt?: string;
  }): Promise<AuthSession | undefined> {
    return (await this.repository()).markRefreshRotated(input);
  }

  async listActiveSessionsByUser(userId: string, tenantId?: string): Promise<AuthSession[]> {
    return (await this.repository()).listActiveSessionsByUser(userId, tenantId);
  }

  async expireOldSessions(now = new Date()): Promise<SessionCleanupResult> {
    const repository = await this.repository();
    const sessions = await repository.listSessions?.() ?? [];
    const expired: AuthSession[] = [];

    for (const session of sessions) {
      if (session.status === 'active' && new Date(session.expiresAt).getTime() <= now.getTime()) {
        const updated = await repository.markSessionExpired?.(session.id, now.toISOString());
        if (updated) {
          expired.push(updated);
          await this.recordAudit({
            action: 'session_expired',
            status: 'success',
            session: updated,
            reasonCode: 'SESSION_EXPIRED',
          });
        }
      }
    }

    return {
      expiredCount: expired.length,
      cleanedCount: 0,
      cleanedSessionIds: [],
    };
  }

  async cleanupExpiredSessions(now = new Date(), input: SessionCleanupInput = {}): Promise<SessionCleanupResult> {
    const repository = await this.repository();
    const policy = validateSessionRetentionPolicy(input.sessionPolicy ?? defaultSessionRetentionPolicy);
    const sessions = await repository.listSessions?.() ?? [];
    const deletable = sessions.filter((session) => shouldDeleteSession(session, now, policy));
    const cleanedCount = await repository.deleteSessions?.(deletable.map((session) => session.id)) ?? 0;

    return {
      expiredCount: 0,
      cleanedCount,
      cleanedSessionIds: deletable.slice(0, cleanedCount).map((session) => session.id),
    };
  }

  async validateSession(sessionId: string, now = new Date()): Promise<SessionValidationResult> {
    const session = await this.getSessionById(sessionId);
    if (!session) {
      await this.recordAudit({
        action: 'session_expired',
        status: 'failed',
        sessionId,
        reasonCode: 'SESSION_NOT_FOUND',
      });

      return {
        valid: false,
        code: 'SESSION_NOT_FOUND',
        message: 'Session was not found.',
      };
    }

    if (session.status === 'revoked') {
      await this.recordAudit({
        action: 'session_revoked',
        status: 'denied',
        session,
        reasonCode: 'SESSION_REVOKED',
      });

      return {
        valid: false,
        code: 'SESSION_REVOKED',
        message: 'Session was revoked.',
      };
    }

    if (session.status === 'expired' || new Date(session.expiresAt).getTime() <= now.getTime()) {
      await this.recordAudit({
        action: 'session_expired',
        status: 'denied',
        session,
        reasonCode: 'SESSION_EXPIRED',
      });

      return {
        valid: false,
        code: 'SESSION_EXPIRED',
        message: 'Session expired.',
      };
    }

    await this.recordAudit({
      action: 'session_validated',
      status: 'success',
      session,
    });

    return {
      valid: true,
      session,
    };
  }

  async detectRefreshReuse(input: {
    sessionId: string;
    refreshTokenHash: string;
    /** Resposta que ESTE pedido produz; só o mesmo pedido, do mesmo aparelho, chega ao mesmo valor. */
    newRefreshTokenHash?: string;
    issuedForSession?: boolean;
  }): Promise<RefreshTokenReuseDetectionResult> {
    const currentHash = await this.getRefreshTokenHash(input.sessionId);
    if (!currentHash) {
      return {
        reused: false,
        code: 'REFRESH_TOKEN_INVALID',
      };
    }

    if (currentHash !== input.refreshTokenHash) {
      const previousHash = await this.getPreviousRefreshTokenHash(input.sessionId);
      if (previousHash !== input.refreshTokenHash && !input.issuedForSession) {
        return {
          reused: false,
          code: 'REFRESH_TOKEN_INVALID',
        };
      }

      const session = await this.getSessionById(input.sessionId);
      if (session && previousHash === input.refreshTokenHash && isSameRotationRepeated(session, currentHash, input.newRefreshTokenHash)) {
        return { reused: false, repeated: true, session };
      }

      const revoked = await this.revokeSession({ sessionId: input.sessionId });

      return {
        reused: true,
        code: 'REFRESH_TOKEN_REUSED',
        ...(revoked ? { session: revoked } : {}),
      };
    }

    return { reused: false };
  }

  async rotateRefreshToken(input: RefreshTokenRotationInput): Promise<RefreshTokenRotationResult> {
    await this.recordAudit({
      action: 'refresh_requested',
      status: 'success',
      sessionId: input.sessionId,
      ...(input.audit ? { audit: input.audit } : {}),
    });
    const currentHash = hashSessionToken(input.refreshToken);
    const newRefreshTokenHash = hashSessionToken(input.newRefreshToken);
    const reuse = await this.detectRefreshReuse({
      sessionId: input.sessionId,
      refreshTokenHash: currentHash,
      newRefreshTokenHash,
      ...(input.issuedForSession ? { issuedForSession: true } : {}),
    });

    if (reuse.reused) {
      await this.recordAudit({
        action: 'refresh_reused',
        status: 'denied',
        ...(reuse.session ? { session: reuse.session } : {}),
        sessionId: input.sessionId,
        reasonCode: 'REFRESH_TOKEN_REUSED',
        ...(input.audit ? { audit: input.audit } : {}),
      });

      return failure('REFRESH_TOKEN_REUSED', 'Refresh token was reused.');
    }

    if (reuse.code === 'REFRESH_TOKEN_INVALID') {
      await this.recordAudit({
        action: 'refresh_failed',
        status: 'failed',
        sessionId: input.sessionId,
        reasonCode: 'REFRESH_TOKEN_INVALID',
        ...(input.audit ? { audit: input.audit } : {}),
      });

      return failure('REFRESH_TOKEN_INVALID', 'Refresh token is invalid.');
    }

    const validation = input.validatedSession
      ? validateProvidedSession(input.validatedSession)
      : await this.validateSession(input.sessionId);
    if (!validation.valid) {
      if (validation.code === 'SESSION_NOT_FOUND') {
        await this.recordAudit({
          action: 'refresh_failed',
          status: 'failed',
          sessionId: input.sessionId,
          reasonCode: 'REFRESH_TOKEN_INVALID',
          ...(input.audit ? { audit: input.audit } : {}),
        });

        return failure('REFRESH_TOKEN_INVALID', 'Refresh token is invalid.');
      }

      await this.recordAudit({
        action: 'refresh_failed',
        status: 'failed',
        sessionId: input.sessionId,
        reasonCode: validation.code,
        ...(input.audit ? { audit: input.audit } : {}),
      });

      return failure(validation.code, validation.message);
    }

    if (reuse.repeated && reuse.session) return this.repeatRotation(input, reuse.session);

    const rotated = await this.markRefreshRotated({
      sessionId: input.sessionId,
      refreshTokenHash: newRefreshTokenHash,
      expectedRefreshTokenHash: currentHash,
      refreshTokenVersion: validation.session.refreshTokenVersion + 1,
      rotatedAt: input.rotatedAt ?? new Date().toISOString(),
    });

    // Dois envios do mesmo pedido ao mesmo tempo: o outro gravou entre a leitura e a troca condicional.
    if (!rotated) {
      const latest = await this.getSessionById(input.sessionId);
      const latestHash = await this.getRefreshTokenHash(input.sessionId);
      const latestPreviousHash = await this.getPreviousRefreshTokenHash(input.sessionId);
      if (latest && latestPreviousHash === currentHash && isSameRotationRepeated(latest, latestHash, newRefreshTokenHash)) {
        return this.repeatRotation(input, latest);
      }
    }

    if (!rotated) {
      const revoked = await this.revokeSession({ sessionId: input.sessionId });
      await this.recordAudit({
        action: 'refresh_reused',
        status: 'denied',
        ...(revoked ? { session: revoked } : {}),
        sessionId: input.sessionId,
        reasonCode: 'REFRESH_TOKEN_REUSED',
        ...(input.audit ? { audit: input.audit } : {}),
      });

      return failure('REFRESH_TOKEN_REUSED', 'Refresh token was reused.');
    }

    await this.recordAudit({
      action: 'refresh_rotated',
      status: 'success',
      session: rotated,
      ...(input.audit ? { audit: input.audit } : {}),
    });

    return {
      success: true,
      session: rotated,
      refreshToken: input.newRefreshToken,
      refreshTokenVersion: rotated.refreshTokenVersion,
    };
  }

  /** Nada é gravado: a geração, o horário da troca e a validade da sessão continuam os mesmos. */
  private async repeatRotation(input: RefreshTokenRotationInput, session: AuthSession): Promise<RefreshTokenRotationResult> {
    await this.recordAudit({
      action: 'refresh_rotated',
      status: 'success',
      session,
      reasonCode: 'REFRESH_RESPONSE_REPEATED',
      ...(input.audit ? { audit: input.audit } : {}),
    });
    return {
      success: true,
      session,
      refreshToken: input.newRefreshToken,
      refreshTokenVersion: session.refreshTokenVersion,
    };
  }

  async health(): Promise<SessionHealthStatus> {
    if ('health' in this.source) {
      return this.source.health();
    }

    return {
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
      checkedAt: new Date().toISOString(),
    };
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Memoises success only.
   *
   * The factory answers with an UnavailableSessionRepository when the database
   * is down, and that answer used to be cached forever. If the first session
   * operation after boot happened to land in a database hiccup, every
   * authentication failed until someone restarted the process by hand — and the
   * container healthcheck would not have noticed either.
   */
  async repository(): Promise<SessionRepository> {
    if (this.resolvedRepository) {
      return this.resolvedRepository;
    }

    if ('create' in this.source) {
      const created = await this.source.create();
      if (created.health.status === 'unavailable') {
        // Answer this call, but ask again next time: the database may be back.
        return created.repository;
      }
      this.resolvedRepository = created.repository;

      return this.resolvedRepository;
    }

    this.resolvedRepository = this.source;

    return this.source;
  }

  private async recordAudit(input: {
    action: Parameters<AuthSessionAuditRepository['record']>[0]['action'];
    status: Parameters<AuthSessionAuditRepository['record']>[0]['status'];
    session?: AuthSession;
    sessionId?: string;
    /** Sem sessão: a pessoa e o inquilino do evento. */
    userId?: string;
    tenantId?: string;
    reasonCode?: string;
    audit?: {
      requestId?: string;
      ipHash?: string;
      userAgentHash?: string;
    };
  }): Promise<void> {
    if (!this.audit) {
      return;
    }

    const session = input.session;
    await this.audit.record({
      action: input.action,
      status: input.status,
      ...(session?.userId ?? input.userId ? { userId: session?.userId ?? input.userId } : {}),
      ...(session?.tenantId ?? input.tenantId ? { tenantId: session?.tenantId ?? input.tenantId } : {}),
      ...(session?.companyIds[0] ? { companyId: session.companyIds[0] } : {}),
      ...(session?.id ?? input.sessionId ? { sessionId: session?.id ?? input.sessionId } : {}),
      ...(session?.metadata.ipHash ? { ipHash: session.metadata.ipHash } : {}),
      ...(session?.metadata.userAgentHash ? { userAgentHash: session.metadata.userAgentHash } : {}),
      ...(input.audit?.requestId ? { requestId: input.audit.requestId } : {}),
      ...(input.audit?.ipHash ? { ipHash: input.audit.ipHash } : {}),
      ...(input.audit?.userAgentHash ? { userAgentHash: input.audit.userAgentHash } : {}),
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
    });
  }
}

/**
 * Tempo para o mesmo pedido buscar de novo a resposta que o navegador não recebeu (a página saiu, a rede falhou).
 * Cobre as novas tentativas do navegador (até 2 s de espera) e algumas trocas de página seguidas.
 */
export const REFRESH_REPEAT_WINDOW_MS = 10_000;

/**
 * Só é o mesmo pedido se ele produz exatamente a renovação que já está valendo (`JwtTokenIssuer.issueRefreshToken`).
 * Assim a janela nunca abre um segundo ramo: quem não repete o pedido inteiro produz outro valor e é reuso.
 */
function isSameRotationRepeated(session: AuthSession, currentHash: string | undefined, newHash: string | undefined): boolean {
  if (session.status !== 'active' || !newHash || currentHash !== newHash || !session.refreshRotatedAt) return false;
  // `Math.abs`: o horário é de quem gravou, que pode ser outro servidor.
  return Math.abs(Date.now() - Date.parse(session.refreshRotatedAt)) <= REFRESH_REPEAT_WINDOW_MS;
}

export function hashSessionToken(token: string): string {
  return hashValue(token);
}

function failure(
  code: Exclude<RefreshTokenRotationResult, { success: true }>['code'],
  message: string,
): RefreshTokenRotationResult {
  return {
    success: false,
    code,
    message,
  };
}

function validateProvidedSession(session: AuthSession): SessionValidationResult {
  const now = Date.now();
  if (session.status === 'revoked') {
    return { valid: false, code: 'SESSION_REVOKED', message: 'Session was revoked.' };
  }
  if (session.status === 'expired' || new Date(session.expiresAt).getTime() <= now) {
    return { valid: false, code: 'SESSION_EXPIRED', message: 'Session is expired.' };
  }
  return { valid: true, session };
}

function hashValue(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function shouldDeleteSession(
  session: AuthSession,
  now: Date,
  policy: ReturnType<typeof validateSessionRetentionPolicy>,
): boolean {
  if (session.status === 'active') {
    return false;
  }

  const reference = session.status === 'revoked'
    ? session.revokedAt ?? session.updatedAt
    : session.updatedAt;
  const retentionDays = session.status === 'revoked'
    ? policy.revokedSessionRetentionDays
    : policy.expiredSessionRetentionDays;
  const threshold = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;

  return new Date(reference).getTime() <= threshold;
}
