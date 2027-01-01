import type { DatabaseTransaction } from '../../database/index.js';

export const authSessionStatuses = ['active', 'revoked', 'expired'] as const;

export type AuthSessionStatus = typeof authSessionStatuses[number];

export type AuthSessionMetadata = {
  deviceId?: string;
  deviceName?: string;
  ipHash?: string;
  userAgentHash?: string;
};

export type AuthSession = {
  id: string;
  userId: string;
  tenantId: string;
  companyIds: string[];
  allowedBusinessUnitIds?: string[];
  role: string;
  status: AuthSessionStatus;
  refreshTokenVersion: number;
  metadata: AuthSessionMetadata;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  revokedAt?: string;
  lastUsedAt?: string;
  refreshRotatedAt?: string;
};

export type SessionIdentity = {
  userId: string;
  tenantId: string;
  companyIds: string[];
  allowedBusinessUnitIds?: string[];
  role: string;
  issued: boolean;
};

export type CreateSessionInput = {
  userId: string;
  tenantId: string;
  companyIds: string[];
  allowedBusinessUnitIds?: string[];
  role: string;
  metadata?: AuthSessionMetadata;
  expiresAt: string;
  refreshTokenVersion?: number;
  /**
   * F1-FIX3: início da sessão. Só a troca de empresa passa (herda o da sessão de origem): trocar de
   * empresa não é "entrar de novo" e não renova a reautenticação recente (2FA sem senha).
   */
  createdAt?: string;
};

/** F1-FIX3 item 5: troca de sessão numa transação só (revoga a antiga e cria a nova). */
export type SwitchSessionInput = {
  /** Revogação condicional da sessão atual: só se ainda ATIVA e com este hash de refresh. */
  revoke: { sessionId: string; expectedRefreshTokenHash: string; revokedAt?: string };
  create: CreateSessionInput;
};

/** Emissão do par da sessão nova, chamada DENTRO da transação; se lançar, nada muda. */
/**
 * F1-D3: `transaction` é a transação da troca (no Postgres; em memória não existe). O que o emissor
 * gravar nela (a auditoria da troca) confirma ou é desfeito junto com a troca.
 */
export type SwitchSessionIssuer<T> = (session: AuthSession, transaction?: DatabaseTransaction) => Promise<{
  value: T;
  refreshTokenHash: string;
  refreshTokenVersion: number;
  rotatedAt?: string;
}>;

export type SwitchSessionResult<T> = {
  revoked: AuthSession;
  session: AuthSession;
  value: T;
};

export type RevokeSessionInput = {
  sessionId: string;
  revokedAt?: string;
  /**
   * F1-FIX1: revogação condicional (compare-and-swap). Com o hash, só revoga se a sessão ainda
   * estiver ATIVA e com ESTE hash de refresh; senão nada muda e o retorno é `undefined`.
   */
  expectedRefreshTokenHash?: string;
};

export type UpdateSessionMetadataInput = {
  sessionId: string;
  metadata: AuthSessionMetadata;
  updatedAt?: string;
};

export type RevokeAllUserSessionsInput = {
  userId: string;
  revokedAt?: string;
  reasonCode?: string;
};

export type RevokeAllUserSessionsResult = {
  userId: string;
  revokedCount: number;
  revokedSessionIds: string[];
};

export type RevokeOtherUserSessionsInput = {
  userId: string;
  currentSessionId: string;
  tenantId?: string;
  revokedAt?: string;
  reasonCode?: string;
};

export type SessionRetentionPolicy = {
  expiredSessionRetentionDays: number;
  revokedSessionRetentionDays: number;
  minimumRetentionDays: number;
};

export type SessionAuditRetentionPolicy = {
  defaultRetentionDays: number;
  criticalEventRetentionDays: number;
  minimumCriticalRetentionDays: number;
};

export type SessionCleanupInput = {
  now?: Date;
  sessionPolicy?: SessionRetentionPolicy;
  auditPolicy?: SessionAuditRetentionPolicy;
};

export type SessionCleanupResult = {
  expiredCount: number;
  cleanedCount: number;
  cleanedSessionIds: string[];
};

export type RefreshTokenRotationInput = {
  sessionId: string;
  refreshToken: string;
  newRefreshToken: string;
  /** O selo da renovação apresentada confere com esta sessão: ela foi emitida aqui, mesmo que já não seja a atual nem a anterior. */
  issuedForSession?: boolean;
  /** Session validated by the public handler in this same request. */
  validatedSession?: AuthSession;
  rotatedAt?: string;
  audit?: {
    requestId?: string;
    ipHash?: string;
    userAgentHash?: string;
  };
};

export type RefreshTokenRotationResult =
  | {
      success: true;
      session: AuthSession;
      refreshToken: string;
      refreshTokenVersion: number;
    }
  | {
      success: false;
      code: 'SESSION_EXPIRED' | 'SESSION_REVOKED' | 'REFRESH_TOKEN_REUSED' | 'REFRESH_TOKEN_INVALID';
      message: string;
    };

export type RefreshTokenReuseDetectionResult = {
  reused: boolean;
  /** O mesmo pedido chegou de novo, em seguida: devolve a mesma resposta, sem gerar outra renovação. */
  repeated?: boolean;
  code?: 'REFRESH_TOKEN_REUSED' | 'REFRESH_TOKEN_INVALID';
  session?: AuthSession;
};

export type SessionValidationResult =
  | {
      valid: true;
      session: AuthSession;
    }
  | {
      valid: false;
      code: 'SESSION_EXPIRED' | 'SESSION_REVOKED' | 'SESSION_NOT_FOUND';
      message: string;
    };

export type SessionRepository = {
  createSession(input: CreateSessionInput): Promise<AuthSession>;
  getSessionById(sessionId: string): Promise<AuthSession | undefined>;
  getRefreshTokenHash(sessionId: string): Promise<string | undefined>;
  getPreviousRefreshTokenHash(sessionId: string): Promise<string | undefined>;
  revokeSession(input: RevokeSessionInput): Promise<AuthSession | undefined>;
  updateSessionMetadata(input: UpdateSessionMetadataInput): Promise<AuthSession | undefined>;
  markRefreshRotated(input: {
    sessionId: string;
    refreshTokenHash?: string;
    expectedRefreshTokenHash?: string;
    refreshTokenVersion?: number;
    rotatedAt?: string;
  }): Promise<AuthSession | undefined>;
  listActiveSessionsByUser(userId: string, tenantId?: string): Promise<AuthSession[]>;
  /**
   * F1-FIX3 item 5: atômico. `undefined` quando a revogação condicional não acha a sessão ativa com
   * o hash esperado (troca concorrente): nada é criado. Se `issue` lançar, tudo é desfeito.
   */
  switchSession<T>(input: SwitchSessionInput, issue: SwitchSessionIssuer<T>): Promise<SwitchSessionResult<T> | undefined>;
  listSessions?(): Promise<AuthSession[]>;
  markSessionExpired?(sessionId: string, expiredAt?: string): Promise<AuthSession | undefined>;
  deleteSessions?(sessionIds: string[]): Promise<number>;
};

export type SessionCreationResult = {
  issued: boolean;
  reason?: 'SESSIONS_NOT_IMPLEMENTED';
  identity: SessionIdentity;
};

export interface AuthSessionCleanupJob {
  run(input?: SessionCleanupInput): Promise<SessionCleanupResult>;
}
