import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BillingApiClient, type BillingPlanDto } from "@/services/billing/billing-api-client";
import { PLAN_PRICES_CENTS } from "@matrix";
import { LandingPage } from "./LandingPage";

vi.mock("@/services/billing/billing-api-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/billing/billing-api-client")>();
  return { ...original, BillingApiClient: { ...original.BillingApiClient, listPlans: vi.fn() } };
});

vi.mock("@/lib/api", () => ({ apiRequest: vi.fn() }));

function backendPlan(code: BillingPlanDto["code"], prices: { monthly: number; sixMonth: number; yearly: number }): BillingPlanDto {
  return {
    id: `plan-${code}`,
    code,
    name: code,
    status: "active",
    checkout: { provider: "stripe", monthly: true, sixMonth: true, yearly: true },
    prices,
    limits: {},
    permissions: [],
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:00.000Z",
  };
}

function pricingSection(): HTMLElement {
  const section = document.getElementById("precos");
  if (!section) throw new Error("seção de preços ausente");
  return section;
}

/**
 * Fonte única de preço (A01): a landing mostra o valor que a API publicou.
 * Um preço diferente do catálogo antigo prova que ela não lê mais o literal;
 * a API fora do ar não pode deixar aparecer valor nenhum.
 */
describe("preços da landing vêm de GET /api/billing/plans", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("mostra o preço que a API devolveu, não o do catálogo", async () => {
    vi.mocked(BillingApiClient.listPlans).mockResolvedValue([
      backendPlan("starter", { monthly: 1234, sixMonth: 6000, yearly: 11000 }),
      backendPlan("professional", { monthly: 2345, sixMonth: 12000, yearly: 22000 }),
      backendPlan("business", { monthly: 3456, sixMonth: 18000, yearly: 33000 }),
      backendPlan("enterprise", { monthly: 4567, sixMonth: 24000, yearly: 44000 }),
    ]);
    render(<MemoryRouter><LandingPage /></MemoryRouter>);

    const secao = pricingSection();
    expect(await within(secao).findByText("R$ 12,34")).toBeInTheDocument();
    expect(within(secao).getByText("R$ 45,67")).toBeInTheDocument();
    expect(within(secao).queryByText("R$ 79,90")).not.toBeInTheDocument();
  });

  it("com a API sem responder mostra 'Preços indisponíveis no momento' e nenhum valor", async () => {
    vi.mocked(BillingApiClient.listPlans).mockRejectedValue(new Error("network"));
    render(<MemoryRouter><LandingPage /></MemoryRouter>);

    const secao = pricingSection();
    await waitFor(() => expect(within(secao).getAllByText("Preços indisponíveis no momento").length).toBeGreaterThan(0));
    // DEC-67: a faixa de faturamento ("até R$ 81 mil/ano") é metadado da matriz,
    // não preço; fora dela não pode sobrar valor nenhum.
    expect(secao.querySelectorAll("[data-plan-revenue-band]")).toHaveLength(4);
    const semFaixa = secao.cloneNode(true) as HTMLElement;
    semFaixa.querySelectorAll("[data-plan-revenue-band]").forEach((node) => node.remove());
    expect(semFaixa.textContent ?? "").not.toMatch(/R\$\s*\d/u);
  });

  it("a página inteira não repete preço escrito à mão fora da seção", async () => {
    vi.mocked(BillingApiClient.listPlans).mockRejectedValue(new Error("network"));
    render(<MemoryRouter><LandingPage /></MemoryRouter>);
    await waitFor(() => expect(screen.getAllByText("Preços indisponíveis no momento").length).toBeGreaterThan(0));
    // O painel ilustrativo do topo tem valores de venda de exemplo; o que não
    // pode aparecer é nenhum preço de plano escrito à mão.
    const texto = document.body.textContent ?? "";
    for (const cents of Object.values(PLAN_PRICES_CENTS).flatMap((p) => [p.monthly, p.sixMonth, p.yearly])) {
      const valor = (cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      expect(texto).not.toContain(valor);
    }
  });
});
