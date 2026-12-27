import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PLAN_PRICES_CENTS } from "@matrix";
import { CheckoutPage } from "./CheckoutPage";
import type { CheckoutRepository } from "@/services/billing/CheckoutRepository";

const repoMock: CheckoutRepository = {
  createSession: vi.fn(),
  createPublicSession: vi.fn(),
  requestTrialCode: vi.fn(),
};
const listPlansMock = vi.fn();

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ loading: false, isAuthenticated: false, user: null }),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "company_test" }, workspace: { id: "tenant_test" } } }),
}));
vi.mock("@/services/billing/CheckoutRepository", () => ({
  getCheckoutRepository: () => repoMock,
}));
vi.mock("@/services/billing/billing-api-client", () => ({
  BillingApiClient: { listPlans: (...args: unknown[]) => listPlansMock(...args) },
}));

function plans() {
  return (["starter", "professional", "business", "enterprise"] as const).map((code) => ({
    id: `plan_${code}`, code, name: code, status: "active",
    checkout: { provider: "stripe", monthly: true, sixMonth: true, yearly: true },
    prices: { ...PLAN_PRICES_CENTS[code] },
    limits: {}, permissions: [], createdAt: "2026-11-28T00:00:00.000Z", updatedAt: "2026-11-28T00:00:00.000Z",
  }));
}

function renderCheckout(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/checkout" element={<CheckoutPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

/**
 * Foco de revisão 3: link com o ciclo em outro formato, aberto direto (o mesmo
 * que dar refresh). O ciclo certo ou "Ciclo inválido" — nunca o mensal calado.
 */
describe("CheckoutPage: ciclo do link", () => {
  beforeEach(() => {
    listPlansMock.mockReset();
    listPlansMock.mockResolvedValue(plans());
  });

  it("cycle=annual mostra cobrança anual, o total anual do Avançado e o equivalente mensal (DEC-67)", async () => {
    renderCheckout("/checkout?plan=business&cycle=annual");
    expect(await screen.findByText(/R\$\s*3\.358,80/u)).toBeInTheDocument();
    expect(screen.getByText(/equivale a R\$\s*279,90\/mês/u)).toBeInTheDocument();
    expect(screen.getByText(/economia de R\$\s*1\.440 por ano/u)).toBeInTheDocument();
    expect(screen.getAllByText(/anual/u).length).toBeGreaterThan(0);
    expect(screen.queryByText(/mensal/u)).not.toBeInTheDocument();
  });

  it.each([
    ["semestral", /R\$\s*2\.039,40/u, /semestral/u],
    ["6m", /R\$\s*2\.039,40/u, /semestral/u],
    ["anual", /R\$\s*3\.358,80/u, /anual/u],
  ])("cycle=%s é reconhecido", async (ciclo, preco, rotulo) => {
    renderCheckout(`/checkout?plan=business&cycle=${ciclo}`);
    expect(await screen.findByText(preco)).toBeInTheDocument();
    expect(screen.getAllByText(rotulo).length).toBeGreaterThan(0);
  });

  it.each(["xyz", "semanal", ""])("cycle=%s mostra 'Ciclo inválido' com link para os planos", async (ciclo) => {
    renderCheckout(`/checkout?plan=business&cycle=${ciclo}`);
    expect(await screen.findByRole("heading", { name: "Ciclo inválido" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /planos/i })).toHaveAttribute("href", "/#precos");
    expect(screen.queryByText(/R\$\s*399,90/u)).not.toBeInTheDocument();
    expect(repoMock.createPublicSession).not.toHaveBeenCalled();
  });

  it("cycle=semestral mostra o equivalente mensal do Avançado (DEC-67)", async () => {
    renderCheckout("/checkout?plan=business&cycle=semestral");
    expect(await screen.findByText(/equivale a R\$\s*339,90\/mês/u)).toBeInTheDocument();
  });

  it("sem o parâmetro cycle também não assume mensal", async () => {
    renderCheckout("/checkout?plan=business");
    expect(await screen.findByRole("heading", { name: "Ciclo inválido" })).toBeInTheDocument();
  });
});
