import type { EncryptedCredentialEnvelope } from '../integration-connections/integration-connection.types.js';

export type ObservabilityScope = { tenantId: string; companyId: string };
export type IncidentSeverity = 'info' | 'warning' | 'critical';
export type IncidentStatus = 'open' | 'resolved';
export type ObservabilityProvider = 'uptime-kuma' | 'grafana' | 'prometheus' | 'datadog' | 'custom';
export type ObservabilityIntegrationStatus = 'connected' | 'error';
export type ServiceStatus = 'operational' | 'degraded' | 'down' | 'maintenance' | 'unknown';
export type JobStatus = 'queued' | 'running' | 'success' | 'failed' | 'retrying';
export type TechnicalObjectiveStatus = 'met' | 'breached' | 'not_configured';
export type TechnicalSignalSeverity = 'warning' | 'critical';

export type ObservabilityMetricsSnapshot = ObservabilityScope & {
  id: string;
  source: ObservabilityProvider;
  services: Array<{ id: string; name: string; category: 'integration' | 'queue' | 'worker' | 'external'; status: ServiceStatus; uptime30d: number | null; latencyMs: number | null; lastCheckAt: Date | null }>;
  queues: Array<{ id: string; name: string; pending: number; processing: number; failed: number; rate: number }>;
  jobs: Array<{ id: string; service: string; action: string; status: JobStatus; durationMs: number; createdAt: Date; error?: string }>;
  observedAt: Date;
  ingestedAt: Date;
  ingestedBy: string;
  requestId: string;
};

export type TechnicalObservabilityTargets = {
  maxSnapshotAgeSeconds: number;
  minServiceAvailability30dPercent: number;
  maxServiceLatencyMs: number;
  maxQueueFailedCount: number;
};

export type TechnicalObservabilityObjective = {
  key: string;
  resourceType: 'service' | 'queue';
  resourceId: string;
  metric: 'availability_30d_percent' | 'latency_ms' | 'failed_count';
  status: TechnicalObjectiveStatus;
  observedValue: number | null;
  targetValue: number;
  comparator: 'gte' | 'lte';
};

export type TechnicalObservabilitySignal = {
  key: string;
  severity: TechnicalSignalSeverity;
  resourceType: 'telemetry' | 'service' | 'queue' | 'job';
  resourceId: string;
  condition: 'snapshot_stale' | 'service_down' | 'service_degraded' | 'queue_failed' | 'job_failed' | 'job_retrying';
  observedValue: string | number;
  action: {
    code: 'refresh_metrics_ingestion' | 'restore_service' | 'investigate_service' | 'drain_failed_queue' | 'retry_or_escalate_job' | 'inspect_job_retry';
    description: string;
  };
};

export type TechnicalObservabilityPolicyEvaluation = {
  provenance: 'technical_policy';
  externalNotificationConfigured: false;
  evaluatedAt: Date;
  freshness: 'fresh' | 'stale';
  ageSeconds: number;
  targets: TechnicalObservabilityTargets;
  objectives: TechnicalObservabilityObjective[];
  signals: TechnicalObservabilitySignal[];
};

export type ObservabilityIncident = ObservabilityScope & {
  id: string;
  service: string;
  severity: IncidentSeverity;
  message: string;
  source: string;
  status: IncidentStatus;
  openedAt: Date;
  openedBy: string;
  resolvedAt?: Date;
  resolvedBy?: string;
};

export type ObservabilityAuditEvent = ObservabilityScope & {
  id: string;
  incidentId: string;
  actorId: string;
  action: 'incident.opened' | 'incident.resolved';
  outcome: 'success';
  requestId: string;
  occurredAt: Date;
};

export type ObservabilityIntegration = ObservabilityScope & {
  id: string;
  provider: ObservabilityProvider;
  label: string;
  endpoint: string;
  credentialEnvelope?: EncryptedCredentialEnvelope;
  enabled: boolean;
  status: ObservabilityIntegrationStatus;
  lastTestedAt: Date;
  lastErrorCode?: string;
  createdAt: Date;
  updatedAt: Date;
};

export type ObservabilityIntegrationAuditEvent = ObservabilityScope & {
  id: string;
  integrationId: string;
  actorId: string;
  action: 'integration.saved' | 'integration.enabled' | 'integration.disabled' | 'integration.removed' | 'integration.denied';
  outcome: 'success' | 'rejected';
  requestId: string;
  errorCode?: string;
  occurredAt: Date;
};

export class ObservabilityError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'ObservabilityError';
  }
}
