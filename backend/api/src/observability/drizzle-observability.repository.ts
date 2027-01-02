import { and, desc, eq } from 'drizzle-orm';

import { observabilityAuditEvents, observabilityIncidents, observabilityIntegrationAuditEvents, observabilityIntegrations, observabilityMetricSnapshots } from './observability.schema.js';

import type { DatabaseService } from '../database/index.js';
import type { ObservabilityRepository } from './observability.repository.js';
import type { ObservabilityAuditEvent, ObservabilityIncident, ObservabilityIntegration, ObservabilityIntegrationAuditEvent, ObservabilityMetricsSnapshot, ObservabilityScope } from './observability.types.js';
import type { RowWindow } from '../core/list-page.js';

export class DrizzleObservabilityRepository implements ObservabilityRepository {
  constructor(private readonly database: DatabaseService) {}

  async listIncidents(scope: ObservabilityScope, window?: RowWindow): Promise<ObservabilityIncident[]> {
    const rows = await this.database.withTenantScope(scopeOf(scope), (tx) => {
      const incidents = tx.select().from(observabilityIncidents).where(and(
        eq(observabilityIncidents.tenantId, scope.tenantId),
        eq(observabilityIncidents.companyId, scope.companyId),
      )).orderBy(desc(observabilityIncidents.openedAt), desc(observabilityIncidents.id));
      return window ? incidents.limit(window.limit).offset(window.offset) : incidents;
    });
    return rows.map(fromIncidentRow);
  }

  async openIncident(input: { incident: ObservabilityIncident; audit: ObservabilityAuditEvent }): Promise<ObservabilityIncident> {
    return this.database.withTenantScope(scopeOf(input.incident), async (tx) => {
      const rows = await tx.insert(observabilityIncidents).values(toIncidentInsert(input.incident)).returning();
      await tx.insert(observabilityAuditEvents).values(input.audit);
      const row = rows[0];
      if (!row) throw new Error('OBSERVABILITY_INCIDENT_WRITE_FAILED');
      return fromIncidentRow(row);
    });
  }

  async resolveIncident(input: Parameters<ObservabilityRepository['resolveIncident']>[0]): Promise<ObservabilityIncident | undefined> {
    return this.database.withTenantScope(scopeOf(input.scope), async (tx) => {
      const existingRows = await tx.select().from(observabilityIncidents).where(and(
        eq(observabilityIncidents.id, input.incidentId),
        eq(observabilityIncidents.tenantId, input.scope.tenantId),
        eq(observabilityIncidents.companyId, input.scope.companyId),
      )).for('update');
      const existing = existingRows[0];
      if (!existing) return undefined;
      if (existing.status === 'resolved') return fromIncidentRow(existing);
      const rows = await tx.update(observabilityIncidents).set({
        status: 'resolved',
        resolvedAt: input.resolvedAt,
        resolvedBy: input.actorId,
      }).where(and(
        eq(observabilityIncidents.id, input.incidentId),
        eq(observabilityIncidents.tenantId, input.scope.tenantId),
        eq(observabilityIncidents.companyId, input.scope.companyId),
        eq(observabilityIncidents.status, 'open'),
      )).returning();
      const row = rows[0];
      if (!row) return undefined;
      await tx.insert(observabilityAuditEvents).values({
        ...input.scope,
        id: input.auditId,
        incidentId: row.id,
        actorId: input.actorId,
        action: 'incident.resolved',
        outcome: 'success',
        requestId: input.requestId,
        occurredAt: input.resolvedAt,
      });
      return fromIncidentRow(row);
    });
  }

  async listAudit(scope: ObservabilityScope): Promise<ObservabilityAuditEvent[]> {
    const rows = await this.database.withTenantScope(scopeOf(scope), (tx) => tx.select().from(observabilityAuditEvents).where(and(
      eq(observabilityAuditEvents.tenantId, scope.tenantId),
      eq(observabilityAuditEvents.companyId, scope.companyId),
    )).orderBy(desc(observabilityAuditEvents.occurredAt)));
    return rows.map((row) => ({
      ...row,
      action: row.action as ObservabilityAuditEvent['action'],
      outcome: 'success',
    }));
  }

  async listIntegrations(scope: ObservabilityScope): Promise<ObservabilityIntegration[]> {
    const rows = await this.database.withTenantScope(scopeOf(scope), (tx) => tx.select().from(observabilityIntegrations).where(and(
      eq(observabilityIntegrations.tenantId, scope.tenantId), eq(observabilityIntegrations.companyId, scope.companyId),
    )).orderBy(desc(observabilityIntegrations.createdAt)));
    return rows.map(fromIntegrationRow);
  }

  async findIntegration(scope: ObservabilityScope, id: string): Promise<ObservabilityIntegration | undefined> {
    const rows = await this.database.withTenantScope(scopeOf(scope), (tx) => tx.select().from(observabilityIntegrations).where(and(
      eq(observabilityIntegrations.id, id), eq(observabilityIntegrations.tenantId, scope.tenantId), eq(observabilityIntegrations.companyId, scope.companyId),
    )).limit(1));
    return rows[0] ? fromIntegrationRow(rows[0]) : undefined;
  }

  async saveIntegration(input: { integration: ObservabilityIntegration; audit: ObservabilityIntegrationAuditEvent }): Promise<ObservabilityIntegration> {
    return this.database.withTenantScope(scopeOf(input.integration), async (tx) => {
      const rows = await tx.insert(observabilityIntegrations).values(toIntegrationInsert(input.integration)).returning();
      await tx.insert(observabilityIntegrationAuditEvents).values(toIntegrationAuditInsert(input.audit));
      if (!rows[0]) throw new Error('OBSERVABILITY_INTEGRATION_WRITE_FAILED');
      return fromIntegrationRow(rows[0]);
    });
  }

  async setIntegrationEnabled(input: { scope: ObservabilityScope; id: string; enabled: boolean; updatedAt: Date; audit: ObservabilityIntegrationAuditEvent }): Promise<ObservabilityIntegration | undefined> {
    return this.database.withTenantScope(scopeOf(input.scope), async (tx) => {
      const rows = await tx.update(observabilityIntegrations).set({ enabled: input.enabled, updatedAt: input.updatedAt }).where(and(
        eq(observabilityIntegrations.id, input.id), eq(observabilityIntegrations.tenantId, input.scope.tenantId), eq(observabilityIntegrations.companyId, input.scope.companyId),
      )).returning();
      if (!rows[0]) return undefined;
      await tx.insert(observabilityIntegrationAuditEvents).values(toIntegrationAuditInsert(input.audit));
      return fromIntegrationRow(rows[0]);
    });
  }

  async removeIntegration(input: { scope: ObservabilityScope; id: string; audit: ObservabilityIntegrationAuditEvent }): Promise<boolean> {
    return this.database.withTenantScope(scopeOf(input.scope), async (tx) => {
      const existing = await tx.select({ id: observabilityIntegrations.id }).from(observabilityIntegrations).where(and(
        eq(observabilityIntegrations.id, input.id), eq(observabilityIntegrations.tenantId, input.scope.tenantId), eq(observabilityIntegrations.companyId, input.scope.companyId),
      )).for('update');
      if (!existing[0]) return false;
      await tx.insert(observabilityIntegrationAuditEvents).values(toIntegrationAuditInsert(input.audit));
      const rows = await tx.delete(observabilityIntegrations).where(and(
        eq(observabilityIntegrations.id, input.id), eq(observabilityIntegrations.tenantId, input.scope.tenantId), eq(observabilityIntegrations.companyId, input.scope.companyId),
      )).returning({ id: observabilityIntegrations.id });
      return Boolean(rows[0]);
    });
  }

  async recordIntegrationDenial(event: ObservabilityIntegrationAuditEvent): Promise<void> {
    await this.database.withTenantScope(scopeOf(event), (tx) => tx.insert(observabilityIntegrationAuditEvents).values(toIntegrationAuditInsert(event)));
  }

  async latestMetrics(scope: ObservabilityScope): Promise<ObservabilityMetricsSnapshot | undefined> {
    const rows = await this.database.withTenantScope(scopeOf(scope), (tx) => tx.select().from(observabilityMetricSnapshots).where(and(
      eq(observabilityMetricSnapshots.tenantId, scope.tenantId), eq(observabilityMetricSnapshots.companyId, scope.companyId),
    )).orderBy(desc(observabilityMetricSnapshots.observedAt)).limit(1));
    return rows[0] ? fromMetricsRow(rows[0]) : undefined;
  }

  async saveMetrics(snapshot: ObservabilityMetricsSnapshot): Promise<ObservabilityMetricsSnapshot> {
    const rows = await this.database.withTenantScope(scopeOf(snapshot), (tx) => tx.insert(observabilityMetricSnapshots).values(snapshot).onConflictDoUpdate({
      target: [observabilityMetricSnapshots.tenantId, observabilityMetricSnapshots.companyId, observabilityMetricSnapshots.requestId],
      set: { requestId: snapshot.requestId },
    }).returning());
    if (!rows[0]) throw new Error('OBSERVABILITY_METRICS_WRITE_FAILED');
    return fromMetricsRow(rows[0]);
  }
}

function toIncidentInsert(value: ObservabilityIncident) {
  return { ...value, resolvedAt: value.resolvedAt ?? null, resolvedBy: value.resolvedBy ?? null };
}

function fromIncidentRow(row: typeof observabilityIncidents.$inferSelect): ObservabilityIncident {
  const { resolvedAt, resolvedBy, ...required } = row;
  return {
    ...required,
    severity: row.severity as ObservabilityIncident['severity'],
    status: row.status as ObservabilityIncident['status'],
    ...(resolvedAt ? { resolvedAt } : {}),
    ...(resolvedBy ? { resolvedBy } : {}),
  };
}

function toIntegrationInsert(value: ObservabilityIntegration) {
  return { ...value, credentialEnvelope: value.credentialEnvelope ?? null, lastErrorCode: value.lastErrorCode ?? null };
}

function fromIntegrationRow(row: typeof observabilityIntegrations.$inferSelect): ObservabilityIntegration {
  const { credentialEnvelope, lastErrorCode, ...required } = row;
  return { ...required, provider: row.provider as ObservabilityIntegration['provider'], status: row.status as ObservabilityIntegration['status'], ...(credentialEnvelope ? { credentialEnvelope } : {}), ...(lastErrorCode ? { lastErrorCode } : {}) };
}

function toIntegrationAuditInsert(value: ObservabilityIntegrationAuditEvent) {
  return { ...value, errorCode: value.errorCode ?? null };
}

function fromMetricsRow(row: typeof observabilityMetricSnapshots.$inferSelect): ObservabilityMetricsSnapshot {
  const services = row.services as Array<Omit<ObservabilityMetricsSnapshot['services'][number], 'lastCheckAt'> & { lastCheckAt: string | null }>;
  const jobs = row.jobs as Array<Omit<ObservabilityMetricsSnapshot['jobs'][number], 'createdAt'> & { createdAt: string }>;
  return {
    ...row,
    source: row.source as ObservabilityMetricsSnapshot['source'],
    services: services.map((item) => ({ ...item, lastCheckAt: item.lastCheckAt ? new Date(item.lastCheckAt) : null })),
    queues: row.queues as ObservabilityMetricsSnapshot['queues'],
    jobs: jobs.map((item) => ({ ...item, createdAt: new Date(item.createdAt) })),
  };
}

function scopeOf(scope: ObservabilityScope): ObservabilityScope {
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}
