import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { runtime } from "@/config/runtime";
import { useTenant } from "@/hooks/useTenant";
import { api } from "@/lib/api";
import {
  DEFAULT_HEALTH_CONFIG,
  useHealthScoreStore,
  type HealthScoreConfig,
} from "@/stores/healthScoreStore";

const recordType = "health_score_settings";

export type HealthScoreSettings = {
  id?: string;
  config: HealthScoreConfig;
  overrides: Record<string, number>;
};

type ApiEnvelope<T> = { data: T };
type ApiList<T> = { items: T[] };
type ApiRecord = {
  id?: unknown;
  recordType?: unknown;
  weights?: unknown;
  thresholds?: unknown;
  overrides?: unknown;
};

const defaults = (): HealthScoreSettings => ({
  config: {
    weights: { ...DEFAULT_HEALTH_CONFIG.weights },
    thresholds: { ...DEFAULT_HEALTH_CONFIG.thresholds },
  },
  overrides: {},
});

export function normalizeHealthScoreSettings(record: ApiRecord | undefined): HealthScoreSettings {
  if (!record || record.recordType !== recordType) return defaults();
  const fallback = defaults();
  const weights = isRecord(record.weights) ? record.weights : {};
  const thresholds = isRecord(record.thresholds) ? record.thresholds : {};
  const overrides = isRecord(record.overrides)
    ? Object.fromEntries(Object.entries(record.overrides).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0 && entry[1] <= 100))
    : {};

  return {
    ...(typeof record.id === "string" ? { id: record.id } : {}),
    config: {
      weights: {
        engajamento: numberInRange(weights.engajamento, 0, 1, fallback.config.weights.engajamento),
        financeiro: numberInRange(weights.financeiro, 0, 1, fallback.config.weights.financeiro),
        suporte: numberInRange(weights.suporte, 0, 1, fallback.config.weights.suporte),
        recencia: numberInRange(weights.recencia, 0, 1, fallback.config.weights.recencia),
      },
      thresholds: {
        critical: numberInRange(thresholds.critical, 0, 100, fallback.config.thresholds.critical),
        atRisk: numberInRange(thresholds.atRisk, 0, 100, fallback.config.thresholds.atRisk),
        neutral: numberInRange(thresholds.neutral, 0, 100, fallback.config.thresholds.neutral),
        healthy: numberInRange(thresholds.healthy, 0, 100, fallback.config.thresholds.healthy),
      },
    },
    overrides,
  };
}

async function loadSettings(): Promise<HealthScoreSettings> {
  const response = await api.get<ApiEnvelope<ApiList<ApiRecord>>>("/api/health-score-settings", {
    query: { page: 1, pageSize: 1 },
    retry: false,
    skipGlobalErrorHandler: true,
  });
  return normalizeHealthScoreSettings(response.data.items[0]);
}

async function saveSettings(settings: HealthScoreSettings): Promise<HealthScoreSettings> {
  const body = {
    recordType,
    weights: settings.config.weights,
    thresholds: settings.config.thresholds,
    overrides: settings.overrides,
  };
  const response = settings.id
    ? await api.patch<ApiEnvelope<ApiRecord>>(`/api/health-score-settings/${encodeURIComponent(settings.id)}`, body, { retry: false, skipGlobalErrorHandler: true })
    : await api.post<ApiEnvelope<ApiRecord>>("/api/health-score-settings", body, { retry: false, skipGlobalErrorHandler: true });
  return normalizeHealthScoreSettings(response.data);
}

export function useHealthScoreSettings() {
  const companyId = useTenant().tenant.company.id;
  const queryClient = useQueryClient();
  const localConfig = useHealthScoreStore((state) => state.config);
  const localOverrides = useHealthScoreStore((state) => state.overrides);
  const localSetWeight = useHealthScoreStore((state) => state.setWeight);
  const localSetOverride = useHealthScoreStore((state) => state.setOverride);
  const localReset = useHealthScoreStore((state) => state.resetConfig);
  const queryKey = ["health-score-settings", companyId] as const;
  const query = useQuery({
    queryKey,
    queryFn: loadSettings,
    enabled: runtime.USE_REST_API && Boolean(companyId),
    staleTime: 60_000,
  });
  const effective = runtime.USE_REST_API ? query.data ?? defaults() : { config: localConfig, overrides: localOverrides };
  const mutation = useMutation({
    mutationFn: saveSettings,
    onSuccess: (saved) => queryClient.setQueryData(queryKey, saved),
  });

  const persist = (next: HealthScoreSettings) => mutation.mutateAsync(next);

  return {
    config: effective.config,
    overrides: effective.overrides,
    isLoading: query.isLoading,
    isSaving: mutation.isPending,
    error: query.error ?? mutation.error,
    setWeight: (key: string, value: number) => {
      if (!runtime.USE_REST_API) return localSetWeight(key, value);
      return persist({
        ...effective,
        config: { ...effective.config, weights: { ...effective.config.weights, [key]: value } },
      });
    },
    setOverride: (contactId: string, score: number | null) => {
      if (!runtime.USE_REST_API) return localSetOverride(contactId, score);
      const overrides = { ...effective.overrides };
      if (score === null) delete overrides[contactId];
      else overrides[contactId] = Math.max(0, Math.min(100, score));
      return persist({ ...effective, overrides });
    },
    resetConfig: () => {
      if (!runtime.USE_REST_API) return localReset();
      return persist({ ...effective, config: defaults().config });
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function numberInRange(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}
