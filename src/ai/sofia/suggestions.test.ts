import { afterEach, describe, expect, it, vi } from "vitest";

import type { Invoice } from "@/types/entities";
import type { Client } from "@/types/sofia";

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

/** FIX-O17D (T-O16-05): a fatura só é "vencida" pelo `status` do servidor; o navegador não compara o instante UTC. */
describe("buildSofiaSuggestions: fatura vencida vem do servidor (FIX-O17D, T-O16-05)", () => {
  const client: Client = { id: "c1", name: "Ana", status: "Ativo", tags: [], createdAt: "" };
  const invoice = (status: "aberta" | "vencida", dueAt: string): Invoice => ({
    id: "f1", customer: "Ana", description: "Mensalidade", amount: 150, amountCents: 15_000, openCents: 15_000,
    status, dueAt, createdAt: "2026-11-01T00:00:00.000Z", direction: "receber", clientId: "c1",
  });

  afterEach(() => vi.useRealTimers());

  it("fatura aberta com vencimento 21/12 não vira risco alto às 22h de 20/12 em Brasília", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T01:00:00Z"));
    const s = buildSofiaSuggestions({ ...base, client, invoices: [invoice("aberta", "2026-12-21")] });
    expect(s.commercialRisk.level).toBe("baixo");
  });

  it("fatura marcada vencida pelo servidor vira risco alto", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T01:00:00Z"));
    const s = buildSofiaSuggestions({ ...base, client, invoices: [invoice("vencida", "2026-12-21")] });
    expect(s.commercialRisk).toEqual({ level: "alto", reason: "1 fatura(s) vencida(s) para este cliente." });
  });
});
