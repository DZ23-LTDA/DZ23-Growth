import type {
  AuthSessionAuditHealthStatus,
  AuthSessionAuditRepositoryFactory,
} from './auth-session-audit.factory.js';
import type {
  AuthSessionAuditEvent,
  AuthSessionAuditRecordInput,
  AuthSessionAuditRepository,
  RecentUserEvents,
  SessionAuditCleanupResult,
} from './auth-session-audit.types.js';
import {
  defaultSessionAuditRetentionPolicy,
  validateSessionAuditRetentionPolicy,
} from '../sessions/index.js';

export class AuthSessionAuditService implements AuthSessionAuditRepository {
  private resolvedRepository?: AuthSessionAuditRepository;

  constructor(private readonly source: AuthSessionAuditRepository | AuthSessionAuditRepositoryFactory) {}

  async record(event: AuthSessionAuditRecordInput): Promise<AuthSessionAuditEvent> {
    return (await this.repository()).record(event);
  }

  async listBySession(sessionId: string): Promise<AuthSessionAuditEvent[]> {
    return (await this.repository()).listBySession(sessionId);
  }

  async listByUser(userId: string, recent?: RecentUserEvents): Promise<AuthSessionAuditEvent[]> {
    return (await this.repository()).listByUser(userId, recent);
  }

  async listByTenant(tenantId: string): Promise<AuthSessionAuditEvent[]> {
    return (await this.repository()).listByTenant(tenantId);
  }

  async listCriticalEvents(): Promise<AuthSessionAuditEvent[]> {
    return (await this.repository()).listCriticalEvents?.() ?? [];
  }

  async cleanupOldEvents(now = new Date()): Promise<SessionAuditCleanupResult> {
    const repository = await this.repository();
    const policy = validateSessionAuditRetentionPolicy(defaultSessionAuditRetentionPolicy);
    const allEvents = await listAllEvents(repository);
    const deletable = allEvents.filter((event) => shouldDeleteAuditEvent(event, now, policy));
    const cleanedCount = await repository.deleteEvents?.(deletable.map((event) => event.id)) ?? 0;
    const criticalEvents = await this.listCriticalEvents();

    return {
      cleanedCount,
      cleanedEventIds: deletable.slice(0, cleanedCount).map((event) => event.id),
      retainedCriticalCount: criticalEvents.length,
    };
  }

  async health(): Promise<AuthSessionAuditHealthStatus> {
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

  private async repository(): Promise<AuthSessionAuditRepository> {
    if (this.resolvedRepository) {
      return this.resolvedRepository;
    }

    if ('create' in this.source) {
      const created = await this.source.create();
      // A transient startup/database failure must not pin the service to the
      // unavailable repository for the lifetime of the process. Keep caching
      // successful and development fallback repositories, but retry factory
      // resolution after an unavailable result.
      if (created.health.status !== 'unavailable') {
        this.resolvedRepository = created.repository;
      }

      return created.repository;
    }

    this.resolvedRepository = this.source;

    return this.source;
  }
}

async function listAllEvents(repository: AuthSessionAuditRepository): Promise<AuthSessionAuditEvent[]> {
  return repository.listEvents?.() ?? [];
}

function shouldDeleteAuditEvent(
  event: AuthSessionAuditEvent,
  now: Date,
  policy: ReturnType<typeof validateSessionAuditRetentionPolicy>,
): boolean {
  const retentionDays = isCriticalEvent(event)
    ? policy.criticalEventRetentionDays
    : policy.defaultRetentionDays;
  const threshold = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;

  return new Date(event.createdAt).getTime() <= threshold;
}

function isCriticalEvent(event: AuthSessionAuditEvent): boolean {
  return event.action === 'refresh_reused'
    || event.action === 'session_revoked'
    || event.action === 'session_revoke_all_requested'
    || event.action === 'passkey_authentication_failed'
    || event.action === 'passkey_removed'
    || event.action === 'credential_removed'
    || event.action === 'second_factor_request';
}
