import { describe, expect, it } from "vitest";

import { opportunitiesToColumns, type OpportunityOption } from "@/features/crm/lookups";

import { computeSnapshot, DEFAULT_HEALTH_CONFIG } from "./healthScoreStore";

/** F2-I4: a Saúde do negócio reconhece a etapa ganha do funil novo mesmo com nome próprio. */
describe("computeSnapshot com o funil novo (F2-I4)", () => {
  const contact = { id: "p-1", name: "Padaria Sol", status: "Ativo", tags: [], createdAt: "2026-01-01T00:00:00.000Z" };
  const base = { tasks: [], invoices: [], threads: [] };
  const opportunity = (stageKind: "aberta" | "ganha", stageName: string) => ({
    id: `o-${stageName}`, title: "Plano anual", valueCents: 1000, partyId: "p-1", stageName, stageKind, probabilityBp: 5000,
    updatedAt: "2026-12-01T00:00:00.000Z",
  }) as OpportunityOption;

  it("etapa ganha com nome livre (\"Contrato assinado\") conta como venda ganha no engajamento", () => {
    const aberta = computeSnapshot(contact, DEFAULT_HEALTH_CONFIG, undefined, { ...base, columns: opportunitiesToColumns([opportunity("aberta", "Proposta")]) });
    const ganha = computeSnapshot(contact, DEFAULT_HEALTH_CONFIG, undefined, { ...base, columns: opportunitiesToColumns([opportunity("ganha", "Contrato assinado")]) });
    const engajamento = (snapshot: typeof aberta) => snapshot.factors.find((factor) => factor.key === "engajamento")?.score;
    expect(engajamento(ganha)).toBe((engajamento(aberta) ?? 0) + 15);
  });
});
