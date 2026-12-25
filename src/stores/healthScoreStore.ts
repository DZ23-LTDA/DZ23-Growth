import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";

/**
 * F6-I2: a saúde do cliente é calculada no servidor (`GET /api/reports/indicators/customer-health`). Aqui fica só o que é
 * da tela: rótulo e cor das faixas, o padrão da configuração da empresa e os pesos que versões antigas guardavam neste
 * navegador, oferecidos uma única vez para virarem os pesos da empresa ("Trazer meus pesos", ADR-0009 §2.11).
 */
export type HealthBand = "critico" | "em_risco" | "neutro" | "saudavel" | "promotor";

/** Pesos como o registro da empresa os guarda: fração de 0 a 1; `suporte` é o fator Atendimento. */
export interface StoredHealthWeights {
  engajamento: number;
  financeiro: number;
  suporte: number;
  recencia: number;
}

export interface HealthScoreConfig {
  weights: StoredHealthWeights;
  thresholds: { critical: number; atRisk: number; neutral: number; healthy: number };
}

export interface LegacyHealthSettings {
  weights: StoredHealthWeights;
  overrides: Record<string, number>;
}

export const DEFAULT_HEALTH_CONFIG: HealthScoreConfig = {
  weights: { engajamento: 0.3, financeiro: 0.3, suporte: 0.2, recencia: 0.2 },
  thresholds: { critical: 25, atRisk: 50, neutral: 70, healthy: 85 },
};

export const BAND_META: Record<HealthBand, { label: string; color: string }> = {
  critico: { label: "Crítico", color: "bg-red-500/15 text-red-800 dark:text-red-200 border-red-500/30" },
  em_risco: { label: "Em risco", color: "bg-amber-500/15 text-amber-800 dark:text-amber-200 border-amber-500/30" },
  neutro: { label: "Neutro", color: "bg-slate-500/15 text-slate-800 dark:text-slate-200 border-slate-500/30" },
  saudavel: { label: "Saudável", color: "bg-emerald-500/15 text-emerald-800 dark:text-emerald-200 border-emerald-500/30" },
  promotor: { label: "Promotor", color: "bg-sky-500/15 text-sky-800 dark:text-sky-200 border-sky-500/30" },
};

interface State {
  /** Pesos e ajustes de uma versão antiga, ainda não trazidos nem dispensados. */
  legacySettings: LegacyHealthSettings | null;
  clearLegacySettings: () => void;
}

const WEIGHT_KEYS = ["engajamento", "financeiro", "suporte", "recencia"] as const;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isNumberUpTo = (value: unknown, max: number): value is number => typeof value === "number" && value >= 0 && value <= max;

/** O que a versão antiga guardava e difere do padrão; nada de útil (ou dado corrompido) → `null`. */
function legacyFrom(persisted: unknown): LegacyHealthSettings | null {
  if (!isRecord(persisted)) return null;
  const stored = isRecord(persisted.config) && isRecord(persisted.config.weights) ? persisted.config.weights : {};
  const weights = { ...DEFAULT_HEALTH_CONFIG.weights };
  if (WEIGHT_KEYS.every((key) => isNumberUpTo(stored[key], 1))) {
    for (const key of WEIGHT_KEYS) weights[key] = stored[key] as number;
  }
  const overrides = Object.fromEntries(
    Object.entries(isRecord(persisted.overrides) ? persisted.overrides : {}).filter((entry): entry is [string, number] => isNumberUpTo(entry[1], 100)),
  );
  const changed = WEIGHT_KEYS.some((key) => weights[key] !== DEFAULT_HEALTH_CONFIG.weights[key]) || Object.keys(overrides).length > 0;
  return changed ? { weights, overrides } : null;
}

export const useHealthScoreStore = create<State>()(
  persist(
    (set) => ({
      legacySettings: null,
      clearLegacySettings: () => set({ legacySettings: null }),
    }),
    {
      name: "dz23.health_score",
      storage: tenantStorage,
      version: 1,
      migrate: (persisted) => ({ legacySettings: legacyFrom(persisted) }) as State,
    },
  ),
);

registerTenantStore(useHealthScoreStore);
