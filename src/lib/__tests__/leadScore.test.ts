import { describe, it, expect } from "vitest";
import { calcLeadScore } from "@/lib/leadScore";
import type { PipelineDeal } from "@/types/domain";

function baseDeal(overrides: Partial<PipelineDeal> = {}): PipelineDeal {
  return {
    id: "d1",
    company: "Acme",
    contact: "John",
    phone: "1199",
    value: 10_000,
    source: "site",
    probability: 50,
    owner: "Ana",
    priority: "Média",
    lastInteraction: new Date().toISOString(),
    ...overrides,
  };
}

describe("calcLeadScore", () => {
  it("keeps score within 0..100", () => {
    const r = calcLeadScore(baseDeal({ probability: 100, value: 1_000_000, priority: "Alta", hasWhatsapp: true }));
    expect(r.score).toBeGreaterThanOrEqual(0);
    expect(r.score).toBeLessThanOrEqual(100);
  });

  it("labels low-probability, low-value, low-priority deal as Frio or Morno", () => {
    const r = calcLeadScore(
      baseDeal({ probability: 5, value: 100, priority: "Baixa", lastInteraction: "2020-01-01T00:00:00Z" }),
    );
    expect(["Frio", "Morno"]).toContain(r.label);
  });

  it("labels high-signal deal as Quente or Pronto", () => {
    const r = calcLeadScore(baseDeal({ probability: 90, value: 50_000, priority: "Alta", hasWhatsapp: true }));
    expect(["Quente", "Pronto"]).toContain(r.label);
    expect(r.reasons.length).toBeGreaterThan(0);
  });

  it("penalizes deals with no interaction for 30+ days", () => {
    const old = new Date(Date.now() - 60 * 86_400_000).toISOString();
    const fresh = new Date().toISOString();
    const stale = calcLeadScore(baseDeal({ lastInteraction: old }));
    const recent = calcLeadScore(baseDeal({ lastInteraction: fresh }));
    expect(recent.score).toBeGreaterThan(stale.score);
  });
});
