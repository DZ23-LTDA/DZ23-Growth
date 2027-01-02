import { pagePath, readAllPages } from '@/lib/all-pages';
import { runtime } from '@/config/runtime';
import { api } from '@/lib/api';
import { useMonitoringStore, type Incident, type IncidentSeverity, type ObservabilityIntegration, type ObservabilityMetricsSnapshot, type ObservabilityProvider } from '@/stores/monitoringStore';

type Envelope<T> = { data?: T };

function unwrap<T>(value: Envelope<T> | T): T {
  return value && typeof value === 'object' && 'data' in value ? (value as Envelope<T>).data as T : value as T;
}

export type SofiaObservabilitySnapshot = {
  period: { from: string; to: string };
  conversations: { total: number; inbound: number; outbound: number; answered: number; failures: number; averageLatencyMs: number | null; audio: number; images: number; documents: number };
  multimodal: {
    audio: number;
    images: number;
    documents: number;
    failures: number;
    averageLatencyMs: number | null;
    providers: Array<{ provider: string; modality: string; analyses: number; failures: number; averageLatencyMs: number | null }>;
  };
  handoffs: { total: number; pending: number; resolved: number };
  quality: { total: number; positive: number; negative: number; positiveRate: number | null; source: 'team_evaluation' };
  executions: { total: number; completed: number; failed: number; denied: number; averageDurationMs: number | null; providers: Array<{ provider: string; model: string; executions: number; failures: number; averageDurationMs: number | null }> };
  costs: {
    toolOperations: number;
    toolCostUnits: number;
    toolFailures: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    reportedCostUsdMicros: number;
    llmCostStatus: CostStatus;
    byChannel: CostBreakdownByChannel[];
    byUser: CostBreakdownByUser[];
  };
  runtime: {
    checkedAt: string;
    enterpriseEnabled: boolean;
    brain: {
      name: 'Cerebrosofia';
      architecture: 'native';
      /** `verified: false`: DeepSeek/Ollama Cloud sem sonda — configurado, não verificado. */
      llm: {
        configured: boolean;
        healthy: boolean | null;
        latencyMs: number | null;
        verified: boolean;
        providers: Array<{ id: 'deepseek' | 'ollama_cloud' | 'ollama'; configured: boolean; healthy: boolean | null; latencyMs: number | null; verified: boolean }>;
      };
      rag: {
        configured: boolean;
        healthy: boolean | null;
        latencyMs: number | null;
        /** O modelo gera mais posições do que a base guarda: cada vetor é cortado. */
        vectorTruncation?: { configured: number; model: number };
      };
    };
    capabilities: Array<{
      // F0-B5b (D22): a Sofia da v1 tem só texto (DeepSeek/Ollama) e a base de conhecimento.
      id: 'llm' | 'rag';
      providers: string[];
      status: 'operational' | 'configured' | 'unavailable' | 'disabled';
    }>;
  };
  hasData: boolean;
};

type CostStatus = 'provider_reported' | 'provider_reported_partial' | 'not_reported_by_provider';
type CostBreakdownBase = { inputTokens: number; outputTokens: number; totalTokens: number; reportedCostUsdMicros: number; costStatus: CostStatus };
export type CostBreakdownByChannel = CostBreakdownBase & { channel: string };
export type CostBreakdownByUser = CostBreakdownBase & { actorId: string; actorName: string };

export const observabilityService = {
  async evaluateSofiaResponse(input: { messageId: string; score: -1 | 1; note?: string }): Promise<{ messageId: string; score: -1 | 1; updatedAt: string }> {
    if (!runtime.USE_REST_API) throw new Error('Avaliar respostas da Sofia exige o backend DZ23.');
    return unwrap(await api.post<Envelope<{ messageId: string; score: -1 | 1; updatedAt: string }>>('/api/observability/sofia/evaluations', input, { retry: false }));
  },
  async sofiaSnapshot(): Promise<SofiaObservabilitySnapshot | null> {
    if (!runtime.USE_REST_API) return null;
    return unwrap(await api.get<Envelope<SofiaObservabilitySnapshot>>('/api/observability/sofia', { retry: false }));
  },
  async latestMetrics(): Promise<ObservabilityMetricsSnapshot | null> {
    if (!runtime.USE_REST_API) return null;
    return unwrap(await api.get<Envelope<ObservabilityMetricsSnapshot | null>>('/api/observability/metrics', { retry: false }));
  },
  async listIncidents(): Promise<Incident[]> {
    if (!runtime.USE_REST_API) return useMonitoringStore.getState().incidents;
    return readAllPages(async (page) => {
      const answer = await api.get<Envelope<Incident[]> & { meta?: { hasMore?: boolean } }>(pagePath('/api/observability/incidents', page), { retry: false });
      return { data: unwrap(answer), ...(answer.meta ? { meta: answer.meta } : {}) };
    });
  },

  async openIncident(input: { service: string; severity: IncidentSeverity; message: string; source: string }): Promise<Incident> {
    if (!runtime.USE_REST_API) {
      throw new Error('Abertura manual de incidente exige o backend de observabilidade.');
    }
    return unwrap(await api.post<Envelope<Incident>>('/api/observability/incidents', input, { retry: false }));
  },

  async resolveIncident(id: string): Promise<Incident> {
    if (!runtime.USE_REST_API) {
      useMonitoringStore.getState().resolveIncident(id);
      const incident = useMonitoringStore.getState().incidents.find((item) => item.id === id);
      if (!incident) throw new Error('Incidente não encontrado.');
      return incident;
    }
    return unwrap(await api.post<Envelope<Incident>>(`/api/observability/incidents/${id}/resolve`, undefined, { retry: false }));
  },

  async listIntegrations(): Promise<ObservabilityIntegration[]> {
    if (!runtime.USE_REST_API) return useMonitoringStore.getState().integrations;
    return unwrap(await api.get<Envelope<ObservabilityIntegration[]>>('/api/observability/integrations', { retry: false }));
  },

  async createIntegration(input: { provider: ObservabilityProvider; label: string; endpoint: string; apiKey?: string }): Promise<ObservabilityIntegration> {
    if (!runtime.USE_REST_API) throw new Error('Cadastro local de observabilidade não é suportado por este contrato.');
    return unwrap(await api.post<Envelope<ObservabilityIntegration>>('/api/observability/integrations', input, { retry: false }));
  },

  async setIntegrationEnabled(id: string, enabled: boolean): Promise<ObservabilityIntegration> {
    if (!runtime.USE_REST_API) throw new Error('Alteração local de observabilidade não é suportada por este contrato.');
    return unwrap(await api.patch<Envelope<ObservabilityIntegration>>(`/api/observability/integrations/${id}`, { enabled }, { retry: false }));
  },

  async removeIntegration(id: string): Promise<void> {
    if (!runtime.USE_REST_API) throw new Error('Remoção local de observabilidade não é suportada por este contrato.');
    await api.delete(`/api/observability/integrations/${id}`, { retry: false });
  },
};
