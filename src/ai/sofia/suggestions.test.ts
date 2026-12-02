import { describe, expect, it } from "vitest";

import { buildSofiaSuggestions, type SuggestionDeal } from "./suggestions";

/**
 * F2-I4: a oportunidade das sugestões é a do funil novo (`/api/crm`, C7): título, notas, última
 * mudança e a probabilidade da etapa em pontos-base. Antes era o registro antigo `deals`.
 */
const base = { tasks: [], invoices: [], articles: [] };
const recente = new Date().toISOString();

function deal(partial: Partial<SuggestionDeal> = {}): SuggestionDeal {
  return { title: "Plano anual", updatedAt: recente, probabilityBp: 5000, ...partial };
}

describe("buildSofiaSuggestions com a oportunidade do funil novo (F2-I4)", () => {
  it("probabilidade da etapa abaixo de 30% vira risco médio", () => {
    const s = buildSofiaSuggestions({ ...base, deal: deal({ probabilityBp: 2000 }) });
    expect(s.commercialRisk).toEqual({ level: "médio", reason: "Probabilidade baixa (20%)." });
  });

  it("oportunidade parada há mais de 7 dias vira risco médio", () => {
    const old = new Date(Date.now() - 10 * 24 * 3_600_000).toISOString();
    const s = buildSofiaSuggestions({ ...base, deal: deal({ updatedAt: old }) });
    expect(s.commercialRisk.reason).toBe("Oportunidade sem movimento há mais de 7 dias.");
  });

  it("probabilidade a partir de 60% sugere enviar a proposta", () => {
    const s = buildSofiaSuggestions({ ...base, client: { id: "c", name: "Ana", status: "Ativo", tags: [], createdAt: "" }, deal: deal({ probabilityBp: 7000 }) });
    expect(s.nextAction).toBe("Enviar proposta comercial para fechar oportunidade.");
  });

  it("sem oportunidade e com cliente sugere registrar no funil", () => {
    const s = buildSofiaSuggestions({ ...base, client: { id: "c", name: "Ana", status: "Ativo", tags: [], createdAt: "" } });
    expect(s.nextAction).toBe("Registrar oportunidade no funil.");
  });
});
