import type { ObservabilityAuditEvent, ObservabilityIncident, ObservabilityIntegration, ObservabilityIntegrationAuditEvent, ObservabilityMetricsSnapshot, ObservabilityScope } from './observability.types.js';
import type { RowWindow } from '../core/list-page.js';

export interface ObservabilityRepository {
  listIncidents(scope: ObservabilityScope, window?: RowWindow): Promise<ObservabilityIncident[]>;
  openIncident(input: { incident: ObservabilityIncident; audit: ObservabilityAuditEvent }): Promise<ObservabilityIncident>;
  resolveIncident(input: {
    scope: ObservabilityScope;
    incidentId: string;
    actorId: string;
    resolvedAt: Date;
    auditId: string;
    requestId: string;
  }): Promise<ObservabilityIncident | undefined>;
  listAudit(scope: ObservabilityScope): Promise<ObservabilityAuditEvent[]>;
  listIntegrations(scope: ObservabilityScope): Promise<ObservabilityIntegration[]>;
  findIntegration(scope: ObservabilityScope, id: string): Promise<ObservabilityIntegration | undefined>;
  saveIntegration(input: { integration: ObservabilityIntegration; audit: ObservabilityIntegrationAuditEvent }): Promise<ObservabilityIntegration>;
  setIntegrationEnabled(input: { scope: ObservabilityScope; id: string; enabled: boolean; updatedAt: Date; audit: ObservabilityIntegrationAuditEvent }): Promise<ObservabilityIntegration | undefined>;
  removeIntegration(input: { scope: ObservabilityScope; id: string; audit: ObservabilityIntegrationAuditEvent }): Promise<boolean>;
  recordIntegrationDenial(event: ObservabilityIntegrationAuditEvent): Promise<void>;
  latestMetrics(scope: ObservabilityScope): Promise<ObservabilityMetricsSnapshot | undefined>;
  saveMetrics(snapshot: ObservabilityMetricsSnapshot): Promise<ObservabilityMetricsSnapshot>;
}
