import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", () => ({ api }));

import { listOpportunityOptions, opportunitiesToColumns, type OpportunityOption } from "./lookups";

/** F2-I4: oportunidades do funil novo para os painéis que liam o recurso antigo `deals`. */
const stage = (id: string, name: string, kind: "aberta" | "ganha" | "perdida", probabilityBp: number) => ({
  id, pipelineId: "f-1", name, kind, probabilityBp, position: 0, createdAt: "", updatedAt: "",
});

describe("listOpportunityOptions (F2-I4)", () => {
  beforeEach(() => {
    api.get.mockReset();
  });

  it("lê /api/crm/opportunities e /api/crm/pipelines e junta o nome e a probabilidade da etapa", async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === "/api/crm/pipelines") return { data: { items: [{ id: "f-1", stages: [stage("s-1", "Proposta", "aberta", 5000), stage("s-2", "Ganho", "ganha", 10000)] }] } };
      if (path === "/api/crm/opportunities") return { data: { items: [{ id: "o-1", stageId: "s-1", title: "Plano anual", valueCents: 150000, status: "aberta" }] } };
      throw new Error(`rota inesperada ${path}`);
    });
    const items = await listOpportunityOptions();
    const paths = api.get.mock.calls.map(([path]) => path);
    expect(items).toEqual([expect.objectContaining({ id: "o-1", stageName: "Proposta", stageKind: "aberta", probabilityBp: 5000 })]);
    expect(paths).toEqual(expect.arrayContaining(["/api/crm/pipelines", "/api/crm/opportunities"]));
    expect(paths.some((path: string) => /\/api\/deals/.test(path))).toBe(false);
  });
});

describe("opportunitiesToColumns (Saúde do negócio, F2-I4)", () => {
  it("agrupa por etapa, com valor em reais, probabilidade em % e cliente da oportunidade", () => {
    const rows = [
      { id: "o-1", title: "Plano anual", valueCents: 150000, partyId: "p-1", stageName: "Proposta", stageKind: "aberta", probabilityBp: 5000, updatedAt: "2026-12-01T10:00:00.000Z" },
      { id: "o-2", title: "Renovação", valueCents: 99, partyId: "p-1", stageName: "Fechado", stageKind: "ganha", probabilityBp: 10000, updatedAt: "2026-12-01T10:00:00.000Z" },
    ] as OpportunityOption[];
    const columns = opportunitiesToColumns(rows);
    expect(columns.map((column) => [column.id, column.title])).toEqual([["aberta:Proposta", "Proposta"], ["ganha:Fechado", "Fechado"]]);
    expect(columns[0].deals[0]).toMatchObject({ id: "o-1", company: "Plano anual", value: 1500, probability: 50, clientId: "p-1", lastInteraction: "2026-12-01T10:00:00.000Z" });
    expect(columns[1].deals[0].value).toBe(0.99);
  });
});
