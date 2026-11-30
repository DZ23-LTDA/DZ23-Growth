import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { OperationalPolicyPanel } from "@/components/monitoring/OperationalPolicyPanel";
import type { TechnicalObservabilityPolicyEvaluation } from "@/stores/monitoringStore";

const policy: TechnicalObservabilityPolicyEvaluation = {
  provenance: "technical_policy",
  externalNotificationConfigured: false,
  evaluatedAt: "2026-08-15T12:00:00.000Z",
  freshness: "fresh",
  ageSeconds: 30,
  targets: { maxSnapshotAgeSeconds: 900, minServiceAvailability30dPercent: 99.5, maxServiceLatencyMs: 2000, maxQueueFailedCount: 0 },
  objectives: [{ key: "api-uptime", resourceType: "service", resourceId: "api", metric: "availability_30d_percent", status: "not_configured", observedValue: null, targetValue: 99.5, comparator: "gte" }],
  signals: [],
};

describe("OperationalPolicyPanel", () => {
  it("does not claim commercial SLO, external notification or success without data", () => {
    render(<OperationalPolicyPanel policy={policy} />);

    expect(screen.getByText("Política técnica interna; não é SLO comercial")).toBeInTheDocument();
    expect(screen.getByText(/Notificação externa não configurada/)).toBeInTheDocument();
    expect(screen.getByText("Sem dados")).toBeInTheDocument();
    expect(screen.getByText(/Nenhum sinal detectado nesta amostra/)).toBeInTheDocument();
    expect(screen.queryByText("Todos os sistemas operacionais")).not.toBeInTheDocument();
  });

  it("keeps the empty state honest before the first snapshot", () => {
    render(<OperationalPolicyPanel />);
    expect(screen.getByText(/Nenhuma conformidade é presumida sem dados/)).toBeInTheDocument();
  });
});
