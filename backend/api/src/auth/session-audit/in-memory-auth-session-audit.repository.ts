import { randomUUID } from 'node:crypto';

import type {
  AuthSessionAuditEvent,
  AuthSessionAuditRecordInput,
  AuthSessionAuditRepository,
} from './auth-session-audit.types.js';

export class InMemoryAuthSessionAuditRepository implements AuthSessionAuditRepository {
  private readonly events: AuthSessionAuditEvent[] = [];

  async record(input: AuthSessionAuditRecordInput): Promise<AuthSessionAuditEvent> {
    const event: AuthSessionAuditEvent = {
      id: randomUUID(),
      action: input.action,
      status: input.status,
      createdAt: input.createdAt ?? new Date().toISOString(),
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
      ...(input.companyId ? { companyId: input.companyId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.ipHash ? { ipHash: input.ipHash } : {}),
      ...(input.userAgentHash ? { userAgentHash: input.userAgentHash } : {}),
    };
    this.events.push(event);

    return event;
  }

  async listBySession(sessionId: string): Promise<AuthSessionAuditEvent[]> {
    return this.events.filter((event) => event.sessionId === sessionId);
  }

  async listByUser(userId: string): Promise<AuthSessionAuditEvent[]> {
    return this.events.filter((event) => event.userId === userId);
  }

  async listByTenant(tenantId: string): Promise<AuthSessionAuditEvent[]> {
    return this.events.filter((event) => event.tenantId === tenantId);
  }

  async listEvents(): Promise<AuthSessionAuditEvent[]> {
    return [...this.events];
  }

  async listCriticalEvents(): Promise<AuthSessionAuditEvent[]> {
    return this.events.filter((event) => isCriticalEvent(event));
  }

  async deleteEvents(eventIds: string[]): Promise<number> {
    let deleted = 0;

    for (const eventId of eventIds) {
      const index = this.events.findIndex((event) => event.id === eventId);
      if (index >= 0) {
        this.events.splice(index, 1);
        deleted += 1;
      }
    }

    return deleted;
  }
}

function isCriticalEvent(event: AuthSessionAuditEvent): boolean {
  return event.action === 'refresh_reused'
    || event.action === 'session_revoked'
    || event.action === 'session_revoke_all_requested';
}
