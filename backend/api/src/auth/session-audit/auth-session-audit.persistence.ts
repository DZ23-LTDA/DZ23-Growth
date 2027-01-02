import type {
  AuthSessionAuditEvent,
  AuthSessionAuditRecordInput,
  AuthSessionAuditRepository,
  RecentUserEvents,
} from './auth-session-audit.types.js';

export type AuthSessionAuditPersistenceRecordInput = {
  userId?: string;
  tenantId?: string;
  companyId?: string;
  sessionId?: string;
  action: string;
  status: string;
  reasonCode?: string;
  requestId?: string;
  ipHash?: string;
  userAgentHash?: string;
  createdAt?: Date;
};

export type AuthSessionAuditPersistenceRow = {
  id: string;
  userId?: string | null;
  tenantId?: string | null;
  companyId?: string | null;
  sessionId?: string | null;
  action: string;
  status: string;
  reasonCode?: string | null;
  requestId?: string | null;
  ipHash?: string | null;
  userAgentHash?: string | null;
  createdAt: Date;
};

export interface AuthSessionAuditPersistenceClient {
  insertEvent(input: AuthSessionAuditPersistenceRecordInput): Promise<AuthSessionAuditPersistenceRow>;
  listBySession(sessionId: string): Promise<AuthSessionAuditPersistenceRow[]>;
  listByUser(userId: string, recent?: RecentUserEvents): Promise<AuthSessionAuditPersistenceRow[]>;
  listByTenant(tenantId: string): Promise<AuthSessionAuditPersistenceRow[]>;
}

export class AuthSessionAuditUnavailableError extends Error {
  readonly code = 'AUTH_SESSION_AUDIT_UNAVAILABLE';

  constructor(message = 'Auth session audit repository is unavailable.') {
    super(message);
    this.name = 'AuthSessionAuditUnavailableError';
  }
}

export class DrizzleAuthSessionAuditRepository implements AuthSessionAuditRepository {
  constructor(private readonly client: AuthSessionAuditPersistenceClient) {}

  async record(input: AuthSessionAuditRecordInput): Promise<AuthSessionAuditEvent> {
    try {
      return toEvent(await this.client.insertEvent({
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.tenantId ? { tenantId: input.tenantId } : {}),
        ...(input.companyId ? { companyId: input.companyId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        action: input.action,
        status: input.status,
        ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.ipHash ? { ipHash: input.ipHash } : {}),
        ...(input.userAgentHash ? { userAgentHash: input.userAgentHash } : {}),
        ...(input.createdAt ? { createdAt: new Date(input.createdAt) } : {}),
      }));
    } catch (error) {
      throw normalizeAuthSessionAuditError(error);
    }
  }

  async listBySession(sessionId: string): Promise<AuthSessionAuditEvent[]> {
    try {
      return (await this.client.listBySession(sessionId)).map(toEvent);
    } catch (error) {
      throw normalizeAuthSessionAuditError(error);
    }
  }

  async listByUser(userId: string, recent?: RecentUserEvents): Promise<AuthSessionAuditEvent[]> {
    try {
      return (await this.client.listByUser(userId, recent)).map(toEvent);
    } catch (error) {
      throw normalizeAuthSessionAuditError(error);
    }
  }

  async listByTenant(tenantId: string): Promise<AuthSessionAuditEvent[]> {
    try {
      return (await this.client.listByTenant(tenantId)).map(toEvent);
    } catch (error) {
      throw normalizeAuthSessionAuditError(error);
    }
  }
}

function toEvent(row: AuthSessionAuditPersistenceRow): AuthSessionAuditEvent {
  return {
    id: row.id,
    action: normalizeAction(row.action),
    status: normalizeStatus(row.status),
    createdAt: row.createdAt.toISOString(),
    ...(row.userId ? { userId: row.userId } : {}),
    ...(row.tenantId ? { tenantId: row.tenantId } : {}),
    ...(row.companyId ? { companyId: row.companyId } : {}),
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    ...(row.reasonCode ? { reasonCode: row.reasonCode } : {}),
    ...(row.requestId ? { requestId: row.requestId } : {}),
    ...(row.ipHash ? { ipHash: row.ipHash } : {}),
    ...(row.userAgentHash ? { userAgentHash: row.userAgentHash } : {}),
  };
}

function normalizeAction(action: string): AuthSessionAuditEvent['action'] {
  const allowed: AuthSessionAuditEvent['action'][] = [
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
  ];

  return allowed.includes(action as AuthSessionAuditEvent['action'])
    ? action as AuthSessionAuditEvent['action']
    : 'refresh_failed';
}

function normalizeStatus(status: string): AuthSessionAuditEvent['status'] {
  if (status === 'success' || status === 'failed' || status === 'denied') {
    return status;
  }

  return 'failed';
}

function normalizeAuthSessionAuditError(error: unknown): Error {
  if (error instanceof AuthSessionAuditUnavailableError) {
    return error;
  }

  return new AuthSessionAuditUnavailableError();
}
