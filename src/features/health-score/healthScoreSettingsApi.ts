import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { keepWithinCompany } from "@/features/keep-within-company";
import { useTenant } from "@/hooks/useTenant";
import { api } from "@/lib/api";
import {
  DEFAULT_HEALTH_CONFIG,
  type HealthBand,
  type HealthScoreConfig,
  type LegacyHealthSettings,
  type StoredHealthWeights,
} from "@/stores/healthScoreStore";

/**
 * F6-I2: saúde do cliente. A conta vem pronta do servidor (`useCustomerHealth`); os pesos e os ajustes manuais são da
 * EMPRESA, gravados no registro que já existia (`/api/health-score-settings`, com trilha). Nada fica no navegador.
 */
const recordType = "health_score_settings";
const CUSTOMER_HEALTH_KEY = "customer-health";

export type HealthFactorKey = "engajamento" | "financeiro" | "atendimento" | "recencia";

export interface CustomerHealthFactor {
  key: HealthFactorKey;
  label: string;
  value: number;
  weight: number;
  neutral: boolean;
  restricted: boolean;
  detail: string;
}

export interface CustomerHealthItem {
  customerId: string;
  customerName: string;
  score: number;
  faixa: HealthBand;
  calculatedScore: number;
  manualOverride: number | null;
  factors: CustomerHealthFactor[];
  estimate: true;
  limitations: string[];
}

export interface CustomerHealth {
  estimate: true;
  items: CustomerHealthItem[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  summary: { customerCount: number; averageScore: number | null; faixas: Record<HealthBand, number> };
  /** Pesos inteiros (30 = 30%), já como a conta os usa. */
  config: { weights: Record<HealthFactorKey, number> };
  limitations: string[];
  restricted: string[];
  partial: boolean;
}

export interface CustomerHealthFilters {
  page: number;
  faixa?: HealthBand;
  busca?: string;
}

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

/** Nome de cada fator no registro gravado (o atendimento se chamava "suporte"). */
const STORED_KEY: Record<HealthFactorKey, keyof StoredHealthWeights> = {
  engajamento: "engajamento",
  financeiro: "financeiro",
  atendimento: "suporte",
  recencia: "recencia",
};

/** Peso na escala da tela (passos de 5) e como o registro o guarda (fração). Tabela fixa: a tela não faz conta. */
const STORED_WEIGHT: Readonly<Record<number, number>> = { 0: 0, 5: 0.05, 10: 0.1, 15: 0.15, 20: 0.2, 25: 0.25, 30: 0.3, 35: 0.35, 40: 0.4, 45: 0.45, 50: 0.5, 55: 0.55, 60: 0.6, 65: 0.65, 70: 0.7, 75: 0.75, 80: 0.8, 85: 0.85, 90: 0.9, 95: 0.95, 100: 1 };

const QUIET = { retry: false, skipGlobalErrorHandler: true } as const;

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

async function loadCustomerHealth(filters: CustomerHealthFilters): Promise<CustomerHealth> {
  const response = await api.get<ApiEnvelope<{ customerHealth: CustomerHealth }>>("/api/reports/indicators/customer-health", {
    query: { page: filters.page, ...(filters.faixa ? { faixa: filters.faixa } : {}), ...(filters.busca ? { busca: filters.busca } : {}) },
    ...QUIET,
  });
  return response.data.customerHealth;
}

/** A saúde da carteira, calculada no servidor com o acesso de quem vê. */
export function useCustomerHealth(filters: CustomerHealthFilters, options: { enabled: boolean }) {
  const companyId = useTenant().tenant.company.id;
  return useQuery({
    queryKey: [CUSTOMER_HEALTH_KEY, companyId, filters] as const,
    queryFn: () => loadCustomerHealth(filters),
    enabled: options.enabled && Boolean(companyId),
    placeholderData: keepWithinCompany(companyId),
    retry: false,
  });
}

async function loadSettings(): Promise<HealthScoreSettings> {
  const response = await api.get<ApiEnvelope<ApiList<ApiRecord>>>("/api/health-score-settings", {
    query: { page: 1, pageSize: 1 },
    ...QUIET,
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
    ? await api.patch<ApiEnvelope<ApiRecord>>(`/api/health-score-settings/${encodeURIComponent(settings.id)}`, body, QUIET)
    : await api.post<ApiEnvelope<ApiRecord>>("/api/health-score-settings", body, QUIET);
  return normalizeHealthScoreSettings(response.data);
}

/** Gravação da configuração da empresa; depois de gravar, a conta é pedida de novo ao servidor. */
export function useHealthScoreSettings(options: { enabled: boolean }) {
  const companyId = useTenant().tenant.company.id;
  const queryClient = useQueryClient();
  const queryKey = ["health-score-settings", companyId] as const;
  const query = useQuery({
    queryKey,
    queryFn: loadSettings,
    enabled: options.enabled && Boolean(companyId),
    staleTime: 60_000,
  });
  const mutation = useMutation({
    mutationFn: saveSettings,
    onSuccess: async (saved) => {
      queryClient.setQueryData(queryKey, saved);
      await queryClient.invalidateQueries({ queryKey: [CUSTOMER_HEALTH_KEY, companyId] });
    },
  });

  /** Sem a configuração lida, não grava: gravar o padrão por cima apagaria os ajustes da empresa. */
  const change = async (next: (current: HealthScoreSettings) => HealthScoreSettings): Promise<void> => {
    if (!query.data) throw new Error("A configuração da empresa ainda não foi lida. Atualize a página e tente de novo.");
    await mutation.mutateAsync(next(query.data));
  };

  return {
    ready: query.data !== undefined,
    /** Já existe registro da empresa (gravar é editar); senão, a primeira gravação cria. */
    exists: query.data?.id !== undefined,
    isSaving: mutation.isPending,
    loadError: query.error,
    /** `percent`: inteiro de 0 a 100; o registro guarda a fração. */
    setWeight: (key: HealthFactorKey, percent: number) =>
      change((current) => ({
        ...current,
        config: { ...current.config, weights: { ...current.config.weights, [STORED_KEY[key]]: storedWeight(percent) } },
      })),
    setOverride: (customerId: string, score: number | null) =>
      change((current) => {
        const overrides = { ...current.overrides };
        if (score === null) delete overrides[customerId];
        else overrides[customerId] = score;
        return { ...current, overrides };
      }),
    resetConfig: () => change((current) => ({ ...current, config: defaults().config })),
    /** Traz os pesos antigos do navegador; ajuste que a empresa já gravou prevalece. */
    importLegacy: (legacy: LegacyHealthSettings) =>
      change((current) => ({
        ...current,
        config: { ...current.config, weights: { ...legacy.weights } },
        overrides: { ...legacy.overrides, ...current.overrides },
      })),
  };
}

function storedWeight(percent: number): number {
  const stored = STORED_WEIGHT[percent];
  if (stored === undefined) throw new Error("O peso precisa estar entre 0% e 100%, de 5 em 5.");
  return stored;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function numberInRange(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}
