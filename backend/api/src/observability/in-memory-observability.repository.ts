import type { ObservabilityRepository } from './observability.repository.js';
import type { ObservabilityAuditEvent, ObservabilityIncident, ObservabilityIntegration, ObservabilityIntegrationAuditEvent, ObservabilityMetricsSnapshot, ObservabilityScope } from './observability.types.js';
import type { RowWindow } from '../core/list-page.js';

export class InMemoryObservabilityRepository implements ObservabilityRepository {
  readonly incidents: ObservabilityIncident[] = [];
  readonly audit: ObservabilityAuditEvent[] = [];
  readonly integrations: ObservabilityIntegration[] = [];
  readonly integrationAudit: ObservabilityIntegrationAuditEvent[] = [];
  readonly metrics: ObservabilityMetricsSnapshot[] = [];

  async listIncidents(scope: ObservabilityScope, window?: RowWindow): Promise<ObservabilityIncident[]> {
    return this.incidents.filter((item) => sameScope(item, scope)).slice(window?.offset ?? 0, window ? window.offset + window.limit : undefined).map(copyIncident);
  }

  async openIncident(input: { incident: ObservabilityIncident; audit: ObservabilityAuditEvent }): Promise<ObservabilityIncident> {
    this.incidents.push(copyIncident(input.incident));
    this.audit.push({ ...input.audit });
    return copyIncident(input.incident);
  }

  async resolveIncident(input: Parameters<ObservabilityRepository['resolveIncident']>[0]): Promise<ObservabilityIncident | undefined> {
    const incident = this.incidents.find((item) => item.id === input.incidentId && sameScope(item, input.scope));
    if (!incident) return undefined;
    if (incident.status === 'resolved') return copyIncident(incident);
    incident.status = 'resolved';
    incident.resolvedAt = input.resolvedAt;
    incident.resolvedBy = input.actorId;
    this.audit.push({
      ...input.scope,
      id: input.auditId,
      incidentId: incident.id,
      actorId: input.actorId,
      action: 'incident.resolved',
      outcome: 'success',
      requestId: input.requestId,
      occurredAt: input.resolvedAt,
    });
    return copyIncident(incident);
  }

  async listAudit(scope: ObservabilityScope): Promise<ObservabilityAuditEvent[]> {
    return this.audit.filter((item) => sameScope(item, scope)).map((item) => ({ ...item }));
  }

  async listIntegrations(scope: ObservabilityScope): Promise<ObservabilityIntegration[]> {
    return this.integrations.filter((item) => sameScope(item, scope)).map(copyIntegration);
  }

  async findIntegration(scope: ObservabilityScope, id: string): Promise<ObservabilityIntegration | undefined> {
    const found = this.integrations.find((item) => item.id === id && sameScope(item, scope));
    return found ? copyIntegration(found) : undefined;
  }

  async saveIntegration(input: { integration: ObservabilityIntegration; audit: ObservabilityIntegrationAuditEvent }): Promise<ObservabilityIntegration> {
    this.integrations.push(copyIntegration(input.integration));
    this.integrationAudit.push({ ...input.audit });
    return copyIntegration(input.integration);
  }

  async setIntegrationEnabled(input: { scope: ObservabilityScope; id: string; enabled: boolean; updatedAt: Date; audit: ObservabilityIntegrationAuditEvent }): Promise<ObservabilityIntegration | undefined> {
    const found = this.integrations.find((item) => item.id === input.id && sameScope(item, input.scope));
    if (!found) return undefined;
    found.enabled = input.enabled;
    found.updatedAt = input.updatedAt;
    this.integrationAudit.push({ ...input.audit });
    return copyIntegration(found);
  }

  async removeIntegration(input: { scope: ObservabilityScope; id: string; audit: ObservabilityIntegrationAuditEvent }): Promise<boolean> {
    const index = this.integrations.findIndex((item) => item.id === input.id && sameScope(item, input.scope));
    if (index < 0) return false;
    this.integrations.splice(index, 1);
    this.integrationAudit.push({ ...input.audit });
    return true;
  }

  async recordIntegrationDenial(event: ObservabilityIntegrationAuditEvent): Promise<void> {
    this.integrationAudit.push({ ...event });
  }

  async latestMetrics(scope: ObservabilityScope): Promise<ObservabilityMetricsSnapshot | undefined> {
    const found = this.metrics.filter((item) => sameScope(item, scope)).sort((a, b) => b.observedAt.getTime() - a.observedAt.getTime())[0];
    return found ? structuredClone(found) : undefined;
  }

  async saveMetrics(snapshot: ObservabilityMetricsSnapshot): Promise<ObservabilityMetricsSnapshot> {
    const existing = this.metrics.find((item) => sameScope(item, snapshot) && item.requestId === snapshot.requestId);
    if (existing) return structuredClone(existing);
    this.metrics.push(structuredClone(snapshot));
    return structuredClone(snapshot);
  }
}

function sameScope(value: ObservabilityScope, scope: ObservabilityScope): boolean {
  return value.tenantId === scope.tenantId && value.companyId === scope.companyId;
}

function copyIncident(value: ObservabilityIncident): ObservabilityIncident {
  return { ...value };
}

function copyIntegration(value: ObservabilityIntegration): ObservabilityIntegration {
  return { ...value, ...(value.credentialEnvelope ? { credentialEnvelope: { ...value.credentialEnvelope } } : {}) };
}
