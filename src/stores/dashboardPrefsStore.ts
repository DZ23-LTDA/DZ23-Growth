import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";

export type DashboardWidgetId =
  | "stats"
  | "quickActions"
  | "revenueChart"
  | "activityFeed";

export interface DashboardWidgetMeta {
  id: DashboardWidgetId;
  label: string;
  description: string;
}

export const DASHBOARD_WIDGETS: DashboardWidgetMeta[] = [
  { id: "stats", label: "Indicadores do seu ramo", description: "Os números que mais importam para o seu ramo." },
  { id: "quickActions", label: "Atalhos rápidos", description: "Ações mais comuns em 1 clique." },
  { id: "revenueChart", label: "Recebido x despesas", description: "Gráfico de evolução financeira." },
  { id: "activityFeed", label: "Atividades recentes", description: "Últimas movimentações do tenant." },
];

const defaults: DashboardWidgetId[] = [
  "stats",
  "quickActions",
  "revenueChart",
  "activityFeed",
];

const validWidgetIds = new Set<DashboardWidgetId>(DASHBOARD_WIDGETS.map((widget) => widget.id));

export function sanitizeDashboardWidgets(value: unknown): DashboardWidgetId[] {
  if (!Array.isArray(value)) return defaults;
  if (value.length === 0) return [];
  const enabled = value.filter(
    (item): item is DashboardWidgetId => typeof item === "string" && validWidgetIds.has(item as DashboardWidgetId),
  );
  return enabled.length > 0 ? [...new Set(enabled)] : defaults;
}

interface State {
  enabled: DashboardWidgetId[];
  toggle: (id: DashboardWidgetId) => void;
  reset: () => void;
  setAll: (ids: DashboardWidgetId[]) => void;
}

export const useDashboardPrefsStore = create<State>()(
  persist(
    (set) => ({
      enabled: defaults,
      toggle: (id) =>
        set((s) => ({
          enabled: s.enabled.includes(id)
            ? s.enabled.filter((w) => w !== id)
            : [...s.enabled, id],
        })),
      setAll: (ids) => set({ enabled: ids }),
      reset: () => set({ enabled: defaults }),
    }),
    {
      name: "dz23.dashboard.prefs",
      storage: tenantStorage,
      version: 2,
      migrate: (persisted) => {
        const previous = persisted as Partial<State> | undefined;
        return { ...previous, enabled: sanitizeDashboardWidgets(previous?.enabled) } as State;
      },
      merge: (persisted, current) => {
        const previous = persisted as Partial<State> | undefined;
        return { ...current, ...previous, enabled: sanitizeDashboardWidgets(previous?.enabled) };
      },
    },
  ),
);

registerTenantStore(useDashboardPrefsStore);
