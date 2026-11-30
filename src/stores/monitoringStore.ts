import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import { runtime } from "@/config/runtime";

export type ObservabilityProvider = "uptime-kuma" | "grafana" | "prometheus" | "datadog" | "custom";

export interface ObservabilityIntegration {
  id: string;
  provider: ObservabilityProvider;
  label: string;
  endpoint: string;
  credentialConfigured?: boolean;
  enabled: boolean;
  status?: "connected" | "error";
  lastTestedAt?: string;
  lastErrorCode?: string;
  createdAt: string;
}

export type ServiceStatus = "operational" | "degraded" | "down" | "maintenance" | "unknown";
export type JobStatus = "queued" | "running" | "success" | "failed" | "retrying";
export type IncidentSeverity = "info" | "warning" | "critical";

/**
 * Contratos de dados para quando o backend/observabilidade estiver plugado.
 * Enquanto não houver backend, as listas permanecem vazias e a UI mostra
 * "aguardando backend". Nada de uptime/latência inventados.
 */
export interface MonitoredService {
  id: string;
  name: string;
  category: "integration" | "queue" | "worker" | "external";
  status: ServiceStatus;
  uptime30d: number | null;
  latencyMs: number | null;
  lastCheckAt: string | null;
  source?: ObservabilityProvider;
}

export interface QueueState {
  id: string;
  name: string;
  pending: number;
  processing: number;
  failed: number;
  rate: number;
  source?: ObservabilityProvider;
}

export interface JobLog {
  id: string;
  service: string;
  action: string;
  status: JobStatus;
  durationMs: number;
  createdAt: string;
  error?: string;
  source?: ObservabilityProvider;
}

export interface ObservabilityMetricsSnapshot {
  id: string;
  source: ObservabilityProvider;
  services: MonitoredService[];
  queues: QueueState[];
  jobs: JobLog[];
  observedAt: string;
  ingestedAt: string;
  provenance: "platform_admin_import";
  freshness: "fresh" | "stale";
  ageSeconds: number;
  policy: TechnicalObservabilityPolicyEvaluation;
}

export interface TechnicalObservabilityPolicyEvaluation {
  provenance: "technical_policy";
  externalNotificationConfigured: false;
  evaluatedAt: string;
  freshness: "fresh" | "stale";
  ageSeconds: number;
  targets: {
    maxSnapshotAgeSeconds: number;
    minServiceAvailability30dPercent: number;
    maxServiceLatencyMs: number;
    maxQueueFailedCount: number;
  };
  objectives: TechnicalObservabilityObjective[];
  signals: TechnicalObservabilitySignal[];
}

export interface TechnicalObservabilityObjective {
  key: string;
  resourceType: "service" | "queue";
  resourceId: string;
  metric: "availability_30d_percent" | "latency_ms" | "failed_count";
  status: "met" | "breached" | "not_configured";
  observedValue: number | null;
  targetValue: number;
  comparator: "gte" | "lte";
}

export interface TechnicalObservabilitySignal {
  key: string;
  severity: "warning" | "critical";
  resourceType: "telemetry" | "service" | "queue" | "job";
  resourceId: string;
  condition: "snapshot_stale" | "service_down" | "service_degraded" | "queue_failed" | "job_failed" | "job_retrying";
  observedValue: string | number;
  action: {
    code: "refresh_metrics_ingestion" | "restore_service" | "investigate_service" | "drain_failed_queue" | "retry_or_escalate_job" | "inspect_job_retry";
    description: string;
  };
}

export interface Incident {
  id: string;
  service: string;
  severity: IncidentSeverity;
  message: string;
  openedAt: string;
  resolvedAt?: string;
  source?: string;
  status?: "open" | "resolved";
}

interface State {
  integrations: ObservabilityIntegration[];
  services: MonitoredService[];
  queues: QueueState[];
  jobs: JobLog[];
  incidents: Incident[];
  refreshing: boolean;
  lastRefreshAt: string | null;
  refresh: () => void;
  resolveIncident: (id: string) => void;
  acknowledgeAll: () => void;
  addIntegration: (i: Omit<ObservabilityIntegration, "id" | "createdAt">) => void;
  removeIntegration: (id: string) => void;
  toggleIntegration: (id: string) => void;
}

const uid = () => Math.random().toString(36).slice(2, 10);
const now = () => new Date().toISOString();

export const useMonitoringStore = create<State>()(
  persist(
    (set) => ({
      integrations: [],
      services: [],
      queues: [],
      jobs: [],
      incidents: [],
      refreshing: false,
      lastRefreshAt: null,
      refresh: () => {
        // Sem backend, nada a atualizar. Apenas marca timestamp de tentativa.
        set({ refreshing: true });
        setTimeout(() => set({ refreshing: false, lastRefreshAt: now() }), 300);
      },
      resolveIncident: (id) =>
        set((s) => ({
          incidents: s.incidents.map((i) => (i.id === id ? { ...i, resolvedAt: now() } : i)),
        })),
      acknowledgeAll: () =>
        set((s) => ({
          incidents: s.incidents.map((i) => (i.resolvedAt ? i : { ...i, resolvedAt: now() })),
        })),
      addIntegration: (i) =>
        set((s) => ({
          integrations: [
            ...s.integrations,
            { ...i, id: uid(), createdAt: now() },
          ],
        })),
      removeIntegration: (id) =>
        set((s) => ({ integrations: s.integrations.filter((i) => i.id !== id) })),
      toggleIntegration: (id) =>
        set((s) => ({
          integrations: s.integrations.map((i) =>
            i.id === id ? { ...i, enabled: !i.enabled } : i,
          ),
        })),
    }),
    {
      name: "dz23.monitoring",
      storage: tenantStorage,
      version: 2,
      migrate: (persisted) => {
        if (!runtime.USE_REST_API || !persisted || typeof persisted !== "object") return persisted;
        return { ...(persisted as object), integrations: [], services: [], queues: [], jobs: [], incidents: [] };
      },
    },
  ),
);

registerTenantStore(useMonitoringStore);

export const OBSERVABILITY_PRESETS: Array<{
  provider: ObservabilityProvider;
  label: string;
  hint: string;
  endpointExample: string;
}> = [
  { provider: "uptime-kuma", label: "Uptime Kuma", hint: "Status pages/monitors", endpointExample: "https://kuma.suaempresa.com/api/status-page/heartbeat/geral" },
  { provider: "grafana", label: "Grafana Cloud", hint: "Dashboards & alertas", endpointExample: "https://<stack>.grafana.net/api/datasources/proxy/..." },
  { provider: "prometheus", label: "Prometheus", hint: "Métricas via PromQL", endpointExample: "https://prom.suaempresa.com/api/v1/query" },
  { provider: "datadog", label: "Datadog", hint: "APM/logs/monitors", endpointExample: "https://api.datadoghq.com/api/v1/monitor" },
  { provider: "custom", label: "Custom Webhook", hint: "Endpoint próprio", endpointExample: "https://api.suaempresa.com/observability" },
];
