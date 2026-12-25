import { describe, expect, it } from "vitest";

import { buildAvailabilityNotice } from "./dashboard-availability";

import type { DashboardSummaryDto } from "./dashboard.service";

type Datasets = DashboardSummaryDto["datasets"];

function summary(datasets: Datasets, availability: DashboardSummaryDto["availability"] = "partial") {
  return { availability, datasets };
}

const ok = (resource: string): Datasets[number] =>
  ({ resource, status: "available", recordCount: 3 }) as Datasets[number];
const denied = (resource: string): Datasets[number] =>
  ({ resource, status: "unavailable", recordCount: 0, reasonCode: "PERMISSION_DENIED" }) as Datasets[number];
const broken = (resource: string): Datasets[number] =>
  ({ resource, status: "unavailable", recordCount: 0, reasonCode: "DASHBOARD_DATASET_UNAVAILABLE" }) as Datasets[number];

describe("buildAvailabilityNotice", () => {
  it("says the truth when the reason is permission, not a passing fault", () => {
    const notice = buildAvailabilityNotice(summary([ok("contacts"), denied("finance")]));

    expect(notice?.tone).toBe("permission");
    expect(notice?.title).toContain("Financeiro");
    expect(notice?.detail).toMatch(/administrador/i);
    // The old wording told the owner to wait for something that never clears.
    expect(notice?.detail).not.toMatch(/temporariamente/i);
  });

  it("names the areas so the owner knows what to ask for", () => {
    const notice = buildAvailabilityNotice(summary([denied("finance"), denied("sales")]));

    expect(notice?.detail).toContain("Financeiro");
    expect(notice?.detail).toContain("Vendas");
    expect(notice?.deniedResources).toEqual(["finance", "sales"]);
  });

  it("still reports a real loading fault as a fault", () => {
    const notice = buildAvailabilityNotice(summary([broken("whatsapp")]));

    expect(notice?.tone).toBe("fault");
    expect(notice?.detail).toContain("Atendimento");
    expect(notice?.deniedResources).toEqual([]);
  });

  it("reports both causes without letting the fault hide the permission", () => {
    const notice = buildAvailabilityNotice(summary([denied("finance"), broken("whatsapp")]));

    expect(notice?.tone).toBe("permission");
    expect(notice?.detail).toContain("Financeiro");
    expect(notice?.detail).toContain("Atendimento");
  });

  it("still warns when the panel is partial but gives no per-dataset reason", () => {
    const notice = buildAvailabilityNotice(summary([]));

    expect(notice?.tone).toBe("fault");
    expect(notice?.title).toMatch(/não foi possível carregar/i);
  });

  it("J2-D13: a área que o Início mostra fora do resumo entra na faixa, mesmo com o resumo inteiro", () => {
    expect(buildAvailabilityNotice(summary([ok("contacts")], "available"), ["Agenda"])).toMatchObject({ tone: "permission", title: "Você não tem acesso a Agenda", deniedResources: [] });
    const both = buildAvailabilityNotice(summary([denied("finance"), broken("whatsapp")]), ["Agenda", "Estoque"]);
    expect(both?.detail).toMatch(/^Financeiro, Agenda, Estoque ficam fora do painel.*não foi possível carregar: Atendimento\.$/u);
    // Parcial sem motivo por área: a falha continua dita, ao lado da falta de acesso.
    expect(buildAvailabilityNotice(summary([]), ["Agenda"])?.detail).toContain("Não foi possível carregar alguns indicadores");
  });

  it("says nothing when everything the owner may see was delivered", () => {
    expect(buildAvailabilityNotice(summary([ok("contacts")], "available"))).toBeNull();
    expect(buildAvailabilityNotice(undefined)).toBeNull();
  });
});
