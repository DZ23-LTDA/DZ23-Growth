import { describe, expect, it } from "vitest";

import { sanitizeDashboardWidgets } from "./dashboardPrefsStore";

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
