import type { DatabaseTransaction } from '../../database/index.js';
import type {
  AuthSession,
  AuthSessionStatus,
  CreateSessionInput,
  RevokeSessionInput,
  SessionRepository,
  SwitchSessionInput,
  SwitchSessionIssuer,
  SwitchSessionResult,
  UpdateSessionMetadataInput,
} from './session.types.js';

export type SessionPersistenceRow = {
  id: string;
  userId: string;
  tenantId: string;
  companyId?: string | null;
  allowedBusinessUnitIds?: string[] | null;
  role: string;
  status: string;
  refreshTokenHash?: string | null;
  previousRefreshTokenHash?: string | null;
  refreshTokenVersion: number;
  deviceLabel?: string | null;
  ipHash?: string | null;
  userAgentHash?: string | null;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
  revokedAt?: Date | null;
  lastUsedAt?: Date | null;
  rotatedAt?: Date | null;
};

export interface SessionPersistenceClient {
  insertSession(input: CreateSessionInput): Promise<SessionPersistenceRow>;
  findSessionById(sessionId: string): Promise<SessionPersistenceRow | undefined>;
  findRefreshTokenHash(sessionId: string): Promise<string | undefined>;
  findPreviousRefreshTokenHash(sessionId: string): Promise<string | undefined>;
  revokeSession(input: RevokeSessionInput): Promise<SessionPersistenceRow | undefined>;
  updateSessionMetadata(input: UpdateSessionMetadataInput): Promise<SessionPersistenceRow | undefined>;
  markRefreshRotated(input: {
    sessionId: string;
    refreshTokenHash?: string;
    expectedRefreshTokenHash?: string;
    refreshTokenVersion?: number;
    rotatedAt?: string;
  }): Promise<SessionPersistenceRow | undefined>;
  listActiveSessionsByUser(userId: string, tenantId?: string): Promise<SessionPersistenceRow[]>;
  /** F1-FIX3 item 5: revoga a atual e cria a nova numa transação só (ver o cliente Drizzle). */
  switchSession<T>(
    input: SwitchSessionInput,
    issue: (row: SessionPersistenceRow, transaction?: DatabaseTransaction) => ReturnType<SwitchSessionIssuer<T>>,
  ): Promise<{ revoked: SessionPersistenceRow; session: SessionPersistenceRow; value: T } | undefined>;
}

export class SessionsUnavailableError extends Error {
  readonly code = 'SESSIONS_UNAVAILABLE';

  constructor(message = 'Sessions repository is unavailable.') {
    super(message);
    this.name = 'SessionsUnavailableError';
  }
}

export class DrizzleSessionRepository implements SessionRepository {
  constructor(private readonly client: SessionPersistenceClient) {}

  async createSession(input: CreateSessionInput): Promise<AuthSession> {
    try {
      return toSession(await this.client.insertSession(input));
    } catch (error) {
      throw normalizeSessionError(error);
    }
  }

  async getSessionById(sessionId: string): Promise<AuthSession | undefined> {
    try {
      const row = await this.client.findSessionById(sessionId);

      return row ? toSession(row) : undefined;
    } catch (error) {
      throw normalizeSessionError(error);
    }
  }

  async getRefreshTokenHash(sessionId: string): Promise<string | undefined> {
    try {
      return await this.client.findRefreshTokenHash(sessionId);
    } catch (error) {
      throw normalizeSessionError(error);
    }
  }

  async getPreviousRefreshTokenHash(sessionId: string): Promise<string | undefined> {
    try {
      return await this.client.findPreviousRefreshTokenHash(sessionId);
    } catch (error) {
      throw normalizeSessionError(error);
    }
  }

  async revokeSession(input: RevokeSessionInput): Promise<AuthSession | undefined> {
    try {
      const row = await this.client.revokeSession(input);

      return row ? toSession(row) : undefined;
    } catch (error) {
      throw normalizeSessionError(error);
    }
  }

  async updateSessionMetadata(input: UpdateSessionMetadataInput): Promise<AuthSession | undefined> {
    try {
      const row = await this.client.updateSessionMetadata(input);

      return row ? toSession(row) : undefined;
    } catch (error) {
      throw normalizeSessionError(error);
    }
  }

  async markRefreshRotated(input: {
    sessionId: string;
    refreshTokenHash?: string;
    expectedRefreshTokenHash?: string;
    refreshTokenVersion?: number;
    rotatedAt?: string;
  }): Promise<AuthSession | undefined> {
    try {
      const row = await this.client.markRefreshRotated(input);

      return row ? toSession(row) : undefined;
    } catch (error) {
      throw normalizeSessionError(error);
    }
  }

  async switchSession<T>(input: SwitchSessionInput, issue: SwitchSessionIssuer<T>): Promise<SwitchSessionResult<T> | undefined> {
    // Erro da emissão (inclusive o de "par não emitido") sai como veio; só erro do banco vira
    // SessionsUnavailableError. Nos dois casos a transação foi desfeita.
    let issueError: { error: unknown } | undefined;
    try {
      const result = await this.client.switchSession(input, async (row, transaction) => {
        try {
          return await issue(toSession(row), transaction);
        } catch (error) {
          issueError = { error };
          throw error;
        }
      });
      return result
        ? { revoked: toSession(result.revoked), session: toSession(result.session), value: result.value }
        : undefined;
    } catch (error) {
      if (issueError) throw issueError.error;
      throw normalizeSessionError(error);
    }
  }

  async listActiveSessionsByUser(userId: string, tenantId?: string): Promise<AuthSession[]> {
    try {
      return (await this.client.listActiveSessionsByUser(userId, tenantId)).map(toSession);
    } catch (error) {
      throw normalizeSessionError(error);
    }
  }
}

function toSession(row: SessionPersistenceRow): AuthSession {
  return {
    id: row.id,
    userId: row.userId,
    tenantId: row.tenantId,
    companyIds: row.companyId ? [row.companyId] : [],
    allowedBusinessUnitIds: validBusinessUnitIds(row.allowedBusinessUnitIds),
    role: row.role,
    status: normalizeStatus(row.status),
    refreshTokenVersion: row.refreshTokenVersion,
    metadata: {
      ...(row.deviceLabel ? { deviceName: row.deviceLabel } : {}),
      ...(row.ipHash ? { ipHash: row.ipHash } : {}),
      ...(row.userAgentHash ? { userAgentHash: row.userAgentHash } : {}),
    },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    ...(row.revokedAt ? { revokedAt: row.revokedAt.toISOString() } : {}),
    ...(row.lastUsedAt ? { lastUsedAt: row.lastUsedAt.toISOString() } : {}),
    ...(row.rotatedAt ? { refreshRotatedAt: row.rotatedAt.toISOString() } : {}),
  };
}

function validBusinessUnitIds(value: string[] | null | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)))].sort();
}

function normalizeStatus(status: string): AuthSessionStatus {
  if (status === 'active' || status === 'revoked' || status === 'expired') {
    return status;
  }

  return 'revoked';
}

function normalizeSessionError(error: unknown): Error {
  if (error instanceof SessionsUnavailableError) {
    return error;
  }

  return new SessionsUnavailableError();
}
