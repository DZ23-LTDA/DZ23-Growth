import { randomUUID } from 'node:crypto';

import type {
  AuthSession,
  CreateSessionInput,
  RevokeSessionInput,
  SessionRepository,
  UpdateSessionMetadataInput,
} from './session.types.js';

export class InMemorySessionRepository implements SessionRepository {
  private readonly sessions = new Map<string, AuthSession>();
  private readonly refreshTokenHashes = new Map<string, string>();
  private readonly previousRefreshTokenHashes = new Map<string, string>();

  async createSession(input: CreateSessionInput): Promise<AuthSession> {
    const now = new Date().toISOString();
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
      createdAt: now,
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
