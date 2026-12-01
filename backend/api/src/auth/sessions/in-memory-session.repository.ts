import { randomUUID } from 'node:crypto';

import type {
  AuthSession,
  CreateSessionInput,
  RevokeSessionInput,
  SessionRepository,
  SwitchSessionInput,
  SwitchSessionIssuer,
  SwitchSessionResult,
  UpdateSessionMetadataInput,
} from './session.types.js';

export class InMemorySessionRepository implements SessionRepository {
  private readonly sessions = new Map<string, AuthSession>();
  private readonly refreshTokenHashes = new Map<string, string>();
  private readonly previousRefreshTokenHashes = new Map<string, string>();

  async createSession(input: CreateSessionInput): Promise<AuthSession> {
    const now = new Date().toISOString();
    const createdAt = input.createdAt ?? now;
    const session: AuthSession = {
      id: randomUUID(),
      userId: input.userId,
      tenantId: input.tenantId,
      companyIds: [...input.companyIds],
      allowedBusinessUnitIds: [...(input.allowedBusinessUnitIds ?? [])],
      role: input.role,
      status: 'active',
      refreshTokenVersion: input.refreshTokenVersion ?? 1,
      metadata: input.metadata ?? {},
      createdAt,
      updatedAt: now,
      expiresAt: input.expiresAt,
    };
    this.sessions.set(session.id, session);

    return session;
  }

  async getSessionById(sessionId: string): Promise<AuthSession | undefined> {
    return this.sessions.get(sessionId);
  }

  async getRefreshTokenHash(sessionId: string): Promise<string | undefined> {
    return this.refreshTokenHashes.get(sessionId);
  }

  async getPreviousRefreshTokenHash(sessionId: string): Promise<string | undefined> {
    return this.previousRefreshTokenHashes.get(sessionId);
  }

  async revokeSession(input: RevokeSessionInput): Promise<AuthSession | undefined> {
    const existing = this.sessions.get(input.sessionId);
    if (!existing) {
      return undefined;
    }
    if (input.expectedRefreshTokenHash !== undefined && (
      existing.status !== 'active'
      || this.refreshTokenHashes.get(input.sessionId) !== input.expectedRefreshTokenHash
    )) {
      return undefined;
    }

    const revoked: AuthSession = {
      ...existing,
      status: 'revoked',
      revokedAt: input.revokedAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.sessions.set(revoked.id, revoked);

    return revoked;
  }

  async updateSessionMetadata(input: UpdateSessionMetadataInput): Promise<AuthSession | undefined> {
    const existing = this.sessions.get(input.sessionId);
    if (!existing) {
      return undefined;
    }

    const updated: AuthSession = {
      ...existing,
      metadata: { ...input.metadata },
      updatedAt: input.updatedAt ?? new Date().toISOString(),
    };
    this.sessions.set(updated.id, updated);

    return updated;
  }

  async markRefreshRotated(input: {
    sessionId: string;
    refreshTokenHash?: string;
    expectedRefreshTokenHash?: string;
    refreshTokenVersion?: number;
    rotatedAt?: string;
  }): Promise<AuthSession | undefined> {
    const existing = this.sessions.get(input.sessionId);
    if (!existing) {
      return undefined;
    }
    if (input.expectedRefreshTokenHash
      && this.refreshTokenHashes.get(input.sessionId) !== input.expectedRefreshTokenHash) {
      return undefined;
    }

    const rotated: AuthSession = {
      ...existing,
      refreshTokenVersion: input.refreshTokenVersion ?? existing.refreshTokenVersion + 1,
      refreshRotatedAt: input.rotatedAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.sessions.set(rotated.id, rotated);
    if (input.refreshTokenHash) {
      const currentHash = this.refreshTokenHashes.get(rotated.id);
      if (currentHash) {
        this.previousRefreshTokenHashes.set(rotated.id, currentHash);
      }
      this.refreshTokenHashes.set(rotated.id, input.refreshTokenHash);
    }

    return rotated;
  }

  /**
   * F1-FIX3 item 5: a conferência e a revogação acontecem sem `await` no meio (uma troca concorrente
   * já vê a sessão revogada); se a emissão falhar, o estado volta ao que era.
   */
  async switchSession<T>(input: SwitchSessionInput, issue: SwitchSessionIssuer<T>): Promise<SwitchSessionResult<T> | undefined> {
    const existing = this.sessions.get(input.revoke.sessionId);
    if (!existing
      || existing.status !== 'active'
      || this.refreshTokenHashes.get(existing.id) !== input.revoke.expectedRefreshTokenHash) {
      return undefined;
    }
    const sessionsBefore = new Map(this.sessions);
    const hashesBefore = new Map(this.refreshTokenHashes);
    const previousBefore = new Map(this.previousRefreshTokenHashes);
    const revoked: AuthSession = {
      ...existing,
      status: 'revoked',
      revokedAt: input.revoke.revokedAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.sessions.set(revoked.id, revoked);
    try {
      const created = await this.createSession(input.create);
      const issued = await issue(created);
      const rotated = await this.markRefreshRotated({
        sessionId: created.id,
        refreshTokenHash: issued.refreshTokenHash,
        refreshTokenVersion: issued.refreshTokenVersion,
        ...(issued.rotatedAt ? { rotatedAt: issued.rotatedAt } : {}),
      });
      if (!rotated) throw new Error('SESSION_WRITE_FAILED');
      return { revoked, session: rotated, value: issued.value };
    } catch (error) {
      this.restore(this.sessions, sessionsBefore);
      this.restore(this.refreshTokenHashes, hashesBefore);
      this.restore(this.previousRefreshTokenHashes, previousBefore);
      throw error;
    }
  }

  private restore<V>(target: Map<string, V>, snapshot: Map<string, V>): void {
    target.clear();
    for (const [key, value] of snapshot) target.set(key, value);
  }

  async listActiveSessionsByUser(userId: string, tenantId?: string): Promise<AuthSession[]> {
    return [...this.sessions.values()].filter((session) => (
      session.userId === userId
      && session.status === 'active'
      && (!tenantId || session.tenantId === tenantId)
    ));
  }

  async listSessions(): Promise<AuthSession[]> {
    return [...this.sessions.values()];
  }

  async markSessionExpired(sessionId: string, expiredAt = new Date().toISOString()): Promise<AuthSession | undefined> {
    const existing = this.sessions.get(sessionId);
    if (!existing) {
      return undefined;
    }

    const expired: AuthSession = {
      ...existing,
      status: 'expired',
      updatedAt: expiredAt,
    };
    this.sessions.set(expired.id, expired);

    return expired;
  }

  async deleteSessions(sessionIds: string[]): Promise<number> {
    let deleted = 0;

    for (const sessionId of sessionIds) {
      if (this.sessions.delete(sessionId)) {
        this.refreshTokenHashes.delete(sessionId);
        this.previousRefreshTokenHashes.delete(sessionId);
        deleted += 1;
      }
    }

    return deleted;
  }
}
