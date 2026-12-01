import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAN_CODES, PLAN_LIMITS, PLAN_PRICES_CENTS, PLAN_REVENUE_BANDS } from "@matrix";
import { PLANS_CATALOG, PLAN_BY_ID, recommendPlanByAnnualRevenue } from "@/features/billing/catalog";
import { PricingSection } from "@/components/marketing/PricingSection";
import { PlanCard } from "@/components/billing/PlanCard";
import { FeatureBadge } from "@/components/billing/FeatureBadge";
import { BillingApiClient, type BillingPlanDto } from "@/services/billing/billing-api-client";
import { planCtaAccessibleLabel, publicPlanHighlights } from "@/pages/landing-pricing";

vi.mock("@/services/billing/billing-api-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/billing/billing-api-client")>();
  return { ...original, BillingApiClient: { ...original.BillingApiClient, listPlans: vi.fn() } };
});

/**
 * DEC-67 (dona, 2026-11-30): nova tabela. As chaves internas ficam; o cliente vê
 * Essencial, Controle, Avançado e Performance, o equivalente mensal do semestral
 * e do anual, a economia anual e a faixa de faturamento (só recomendação).
 */
const NOMES = { starter: "Essencial", professional: "Controle", business: "Avançado", enterprise: "Performance" } as const;
const SEMESTRAL_MES = ["R$ 127,90", "R$ 212,40", "R$ 339,90", "R$ 509,90"];
const ANUAL_MES = ["R$ 104,90", "R$ 174,90", "R$ 279,90", "R$ 419,90"];
const ECONOMIA_ANUAL = ["R$ 540", "R$ 900", "R$ 1.440", "R$ 2.160"];

/** Normaliza o espaço não separável que o Intl coloca depois de "R$". */
const texto = (element: HTMLElement) => (element.textContent ?? "").split(String.fromCharCode(160)).join(" ");

function backendPlan(code: (typeof PLAN_CODES)[number]): BillingPlanDto {
  return {
    id: `plan-${code}`,
    code,
    name: NOMES[code],
    status: "active",
    checkout: { provider: "stripe", monthly: true, sixMonth: true, yearly: true },
    prices: PLAN_PRICES_CENTS[code],
    limits: { ...PLAN_LIMITS[code] },
    permissions: [],
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
}

describe("DEC-67: catálogo do front", () => {
  it("mostra os nomes novos, com as chaves internas de sempre", () => {
    expect(PLANS_CATALOG.map((plan) => [plan.id, plan.name])).toEqual(Object.entries(NOMES));
    expect(PLAN_BY_ID.enterprise.cta).toBe("Assinar Performance");
    expect(PLANS_CATALOG.map((plan) => plan.name).join(" ")).not.toMatch(/Starter|Professional|Business|Enterprise/u);
  });

  it("cada plano carrega a faixa de faturamento da matriz", () => {
    for (const plan of PLANS_CATALOG) expect(plan.revenueBand).toBe(PLAN_REVENUE_BANDS[plan.id].label);
  });

  it("usuários 1, 2, 5 e 15, com singular no Essencial", () => {
    expect(PLANS_CATALOG.map((plan) => plan.highlights[0])).toEqual(["1 usuário", "2 usuários", "5 usuários", "15 usuários"]);
    expect(PLANS_CATALOG.map((plan) => plan.limits.seats)).toEqual([1, 2, 5, 15]);
  });

  it("recomenda por faturamento declarado, sem bloquear", () => {
    expect(recommendPlanByAnnualRevenue(50_000)).toBe("starter");
    expect(recommendPlanByAnnualRevenue(200_000)).toBe("professional");
    expect(recommendPlanByAnnualRevenue(1_000_000)).toBe("business");
    expect(recommendPlanByAnnualRevenue(2_000_000)).toBe("enterprise");
  });

  it("os destaques públicos usam singular para 1 usuário", () => {
    const essencial = PLAN_BY_ID.starter;
    expect(publicPlanHighlights(essencial, backendPlan("starter"))[0]).toBe("1 usuário");
    expect(planCtaAccessibleLabel(PLAN_BY_ID.professional)).toBe("Assinar plano Controle");
    expect(planCtaAccessibleLabel(PLAN_BY_ID.enterprise)).toBe("Assinar plano Performance");
  });

  it("o selo de recurso exclusivo do plano maior diz Performance", () => {
    render(<FeatureBadge availability="enterprise" />);
    expect(screen.getByText("Performance")).toBeInTheDocument();
    expect(screen.queryByText("Enterprise")).not.toBeInTheDocument();
  });
});

describe("DEC-67: tabela de preços do site (PricingSection)", () => {
  beforeEach(() => {
    vi.mocked(BillingApiClient.listPlans).mockResolvedValue(PLAN_CODES.map(backendPlan));
  });
  afterEach(() => vi.clearAllMocks());

  async function renderSection() {
    render(<MemoryRouter><PricingSection /></MemoryRouter>);
    const section = document.getElementById("precos");
    if (!section) throw new Error("seção de preços ausente");
    await within(section).findByText("R$ 149,90");
    return section;
  }

  it("mensal: preços novos, nomes novos e faixa de faturamento", async () => {
    const section = await renderSection();
    for (const valor of ["R$ 149,90", "R$ 249,90", "R$ 399,90", "R$ 599,90"]) {
      expect(within(section).getByText(valor)).toBeInTheDocument();
    }
    for (const nome of Object.values(NOMES)) expect(texto(section)).toContain(nome);
    for (const code of PLAN_CODES) expect(texto(section)).toContain(PLAN_REVENUE_BANDS[code].label);
    expect(texto(section)).not.toMatch(/\b(Starter|Professional|Business|Enterprise)\b/u);
    expect(texto(section)).toMatch(/faturamento[^.]*recomenda/iu);
  });

  it("semestral: mostra o equivalente mensal de cada plano", async () => {
    const section = await renderSection();
    await userEvent.click(within(section).getByRole("button", { name: /semestral/iu }));
    for (const valor of SEMESTRAL_MES) expect(texto(section)).toContain(`equivale a ${valor}/mês`);
  });

  it("anual: mostra o equivalente mensal e a economia anual de cada plano", async () => {
    const section = await renderSection();
    await userEvent.click(within(section).getByRole("button", { name: /anual/iu }));
    for (const valor of ANUAL_MES) expect(texto(section)).toContain(`equivale a ${valor}/mês`);
    for (const valor of ECONOMIA_ANUAL) expect(texto(section)).toContain(`economia de ${valor} por ano`);
  });
});

describe("DEC-67: cartão de plano do app (PlanCard)", () => {
  it("anual: equivalente mensal, economia anual e faixa de faturamento", () => {
    render(<PlanCard plan={PLAN_BY_ID.business} cycle="yearly" />);
    const card = document.body;
    expect(texto(card)).toContain("Avançado");
    expect(texto(card)).toContain("equivale a R$ 279,90/mês");
    expect(texto(card)).toContain("economia de R$ 1.440 por ano");
    expect(texto(card)).toContain("R$ 360 mil a R$ 1,5 mi/ano");
  });

  it("semestral: equivalente mensal", () => {
    render(<PlanCard plan={PLAN_BY_ID.professional} cycle="sixMonth" />);
    expect(texto(document.body)).toContain("equivale a R$ 212,40/mês");
  });
});
