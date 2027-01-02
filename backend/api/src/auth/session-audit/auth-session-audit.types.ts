export const authSessionAuditActions = [
  'session_created',
  'session_validated',
  'session_expired',
  'session_revoked',
  'session_device_renamed',
  'session_revoke_all_requested',
  'refresh_requested',
  'refresh_rotated',
  'refresh_reused',
  'refresh_failed',
  'passkey_registered',
  'passkey_authenticated',
  'passkey_authentication_failed',
  'passkey_removed',
  'credential_removed',
  'second_factor_request',
] as const;

export const authSessionAuditStatuses = ['success', 'failed', 'denied'] as const;

export type AuthSessionAuditAction = typeof authSessionAuditActions[number];
export type AuthSessionAuditStatus = typeof authSessionAuditStatuses[number];

export type AuthSessionAuditEvent = {
  id: string;
  userId?: string;
  tenantId?: string;
  companyId?: string;
  sessionId?: string;
  action: AuthSessionAuditAction;
  status: AuthSessionAuditStatus;
  reasonCode?: string;
  requestId?: string;
  ipHash?: string;
  userAgentHash?: string;
  createdAt: string;
};

/** Os `limit` mais novos destas ações, do inquilino pedido ou sem inquilino. */
export type RecentUserEvents = { tenantId: string; actions: readonly AuthSessionAuditAction[]; limit: number };

export type AuthSessionAuditRecordInput = Omit<AuthSessionAuditEvent, 'id' | 'createdAt'> & {
  createdAt?: string;
};

export interface AuthSessionAuditRepository {
  record(event: AuthSessionAuditRecordInput): Promise<AuthSessionAuditEvent>;
  listBySession(sessionId: string): Promise<AuthSessionAuditEvent[]>;
  /** Com `recent`, só os mais novos que interessam, filtrados e cortados no banco. */
  listByUser(userId: string, recent?: RecentUserEvents): Promise<AuthSessionAuditEvent[]>;
  listByTenant(tenantId: string): Promise<AuthSessionAuditEvent[]>;
  listEvents?(): Promise<AuthSessionAuditEvent[]>;
  listCriticalEvents?(): Promise<AuthSessionAuditEvent[]>;
  deleteEvents?(eventIds: string[]): Promise<number>;
}

export type SessionAuditCleanupResult = {
  cleanedCount: number;
  cleanedEventIds: string[];
  retainedCriticalCount: number;
};

export interface AuthSessionAuditCleanupJob {
  run(now?: Date): Promise<SessionAuditCleanupResult>;
}
