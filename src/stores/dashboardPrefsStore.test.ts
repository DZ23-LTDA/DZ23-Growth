import { describe, expect, it } from "vitest";

import { DASHBOARD_WIDGETS, sanitizeDashboardWidgets } from "./dashboardPrefsStore";

describe("dashboard preference migration", () => {
  it("preserves supported preferences and removes legacy widget ids", () => {
    expect(sanitizeDashboardWidgets(["stats", "pulse", "activityFeed", "stats"])).toEqual([
      "stats",
      "activityFeed",
    ]);
  });

  it("restores the safe default when a legacy payload has no supported widgets", () => {
    expect(sanitizeDashboardWidgets(["smartCards", "pulse", "pipelineSummary"])).toEqual([
      "stats",
      "quickActions",
      "revenueChart",
      "activityFeed",
    ]);
  });
});

// F1-FIX6 item 6: o widget de indicadores fala a língua do dono.
describe("rótulos dos painéis do Início", () => {
  it("o painel de indicadores se chama 'Indicadores do seu ramo'", () => {
    expect(DASHBOARD_WIDGETS.find((widget) => widget.id === "stats")?.label).toBe("Indicadores do seu ramo");
    expect(DASHBOARD_WIDGETS.some((widget) => widget.label === "Métricas executivas")).toBe(false);
  });
});
