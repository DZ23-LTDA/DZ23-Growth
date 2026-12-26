import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { PLAN_LIMITS, PLAN_PRICES_CENTS, TRIAL_DAYS } from "@matrix";
import { COMPARISON_FEATURES, PLANS_CATALOG } from "../catalog";
import { CheckoutPage } from "@/pages/CheckoutPage";

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ loading: false, isAuthenticated: false, user: null }),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "company_test" }, workspace: { id: "tenant_test" } } }),
}));
vi.mock("@/services/billing/CheckoutRepository", () => ({
  getCheckoutRepository: () => ({ createSession: vi.fn(), createPublicSession: vi.fn(), requestTrialCode: vi.fn() }),
}));
vi.mock("@/services/billing/billing-api-client", () => ({
  BillingApiClient: {
    listPlans: async () => [{
      id: "plan_business", code: "business", name: "Business", status: "active",
      checkout: { provider: "stripe", monthly: true, sixMonth: true, yearly: true },
      prices: { ...PLAN_PRICES_CENTS.business },
      limits: {}, permissions: [], createdAt: "2026-11-28T00:00:00.000Z", updatedAt: "2026-11-28T00:00:00.000Z",
    }],
  },
}));

const TEXTOS_DE_PLANO = [
  "src/features/billing/catalog.ts",
  "src/components/billing/PlanCard.tsx",
  "src/pages/CheckoutPage.tsx",
  "src/pages/LandingPage.tsx",
  "src/components/marketing/PricingSection.tsx",
  "src/pages/PricingPage.tsx",
  "src/pages/landing-pricing.ts",
  "src/pages/PlansPage.tsx",
  "src/pages/auth/RegisterPage.tsx",
];

function fonte(caminho: string): string {
  // O Vitest do frontend roda na raiz do repositório.
  return readFileSync(resolve(process.cwd(), caminho), "utf8");
}

/** D19: 14 dias grátis, sem cartão — em todo texto de plano e de checkout. */
describe("textos do teste grátis e dos limites (D18, D19)", () => {
  it.each(TEXTOS_DE_PLANO)("%s não promete mais 30 dias nem exige cartão no teste", (caminho) => {
    const texto = fonte(caminho);
    expect(texto).not.toMatch(/30\s*dias|30-day|30 days/iu);
    expect(texto).not.toMatch(/cadastre o cartão|cartão é cadastrado/iu);
  });

  it("o catálogo anuncia 14 dias grátis com o valor da matriz", () => {
    expect(TRIAL_DAYS).toBe(14);
    const starter = PLANS_CATALOG.find((plan) => plan.id === "starter")!;
    expect(starter.cta).toBe("Testar grátis por 14 dias");
    for (const plano of PLANS_CATALOG) {
      expect(plano.tagline).not.toMatch(/30/u);
    }
  });

  it("o catálogo mostra os limites de D18, lidos da matriz", () => {
    for (const plano of PLANS_CATALOG) {
      const matriz = PLAN_LIMITS[plano.id];
      expect(plano.limits.seats).toBe(matriz.users);
      expect(plano.limits.companies).toBe(matriz.companies);
      expect(plano.limits.storageGb).toBe(matriz.storageGb);
      expect(plano.highlights.join(" ")).toContain(`${matriz.users.toLocaleString("pt-BR")} ${matriz.users === 1 ? "usuário" : "usuários"}`);
    }
  });

  it("'Automações' não promete tela: descreve o motor nativo que roda", () => {
    const linha = COMPARISON_FEATURES.find((feature) => feature.id === "automations")!;
    expect(linha.label).toBe("Automações prontas (cobrança, lembretes)");
    for (const plano of ["starter", "professional", "business", "enterprise"] as const) {
      expect(linha.availability[plano]).toBe("included");
    }
  });

  it("o checkout de qualquer plano oferece 14 dias grátis sem cartão", async () => {
    render(
      <MemoryRouter initialEntries={["/checkout?plan=business&cycle=yearly"]}>
        <Routes><Route path="/checkout" element={<CheckoutPage />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: /14 dias grátis/u })).toBeInTheDocument();
    expect(screen.getAllByText(/sem cartão/iu).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Começar teste grátis" })).toBeInTheDocument();
  });
});
