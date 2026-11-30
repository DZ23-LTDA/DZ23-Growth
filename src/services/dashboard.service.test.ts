import { describe, expect, it } from "vitest";

import { dashboardDateRange, dashboardQueryKey, type DashboardSummaryDto } from "./dashboard.service";
import { invalidationKeysFor } from "./queryKeys";

describe("dashboard service", () => {
  it("creates a stable UTC range for the selected global period", () => {
    expect(dashboardDateRange("30d", new Date("2026-08-15T12:00:00.000Z"))).toEqual({
      from: "2026-07-16T12:00:00.000Z",
      to: "2026-08-15T12:00:00.000Z",
    });
  });

  it("isolates cache entries by tenant, company, period and timezone", () => {
    expect(
      dashboardQueryKey("company-a", {
        companyId: "company-a",
        period: "90d",
        timezone: "America/Sao_Paulo",
      }),
    ).toEqual([
      "dashboard",
      "company-a",
      "list",
      "90d",
      "America/Sao_Paulo",
    ]);
  });

  it("invalidates every dashboard filter after a source-domain mutation", () => {
    expect(invalidationKeysFor("finance", "tenant-a")).toContainEqual([
      "dashboard",
      "tenant-a",
    ]);
  });

  it("keeps unavailable operational values nullable in the API contract", () => {
    const service: DashboardSummaryDto["serviceOverview"] = {
      status: "unavailable",
      awaitingTeamResponse: null,
      inProgress: null,
      unassigned: null,
      aboveSla: null,
      firstResponseAverageMinutes: null,
      volumeByChannel: [],
      priorities: [],
    };

    expect(service.awaitingTeamResponse).toBeNull();
    expect(service.status).toBe("unavailable");
  });
});
