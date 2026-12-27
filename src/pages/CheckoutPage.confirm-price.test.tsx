import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CheckoutPage } from "./CheckoutPage";
import type { CheckoutRepository } from "@/services/billing/CheckoutRepository";

const repoMock: CheckoutRepository = {
  createSession: vi.fn(),
  createPublicSession: vi.fn(),
  requestTrialCode: vi.fn(),
};
const listPlansMock = vi.fn();
const authState = vi.hoisted(() => ({ value: { loading: false, isAuthenticated: false, user: null as unknown } }));

vi.mock("@/hooks/useAuth", () => ({ useAuth: () => authState.value }));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "company_test", name: "Empresa" }, workspace: { id: "tenant_test" } } }),
}));
vi.mock("@/services/billing/CheckoutRepository", () => ({ getCheckoutRepository: () => repoMock }));
vi.mock("@/services/billing/billing-api-client", () => ({
  BillingApiClient: { listPlans: (...args: unknown[]) => listPlansMock(...args) },
}));

function plan(prices?: { monthly: number; sixMonth: number; yearly: number }) {
  return {
    id: "plan_professional", code: "professional", name: "Professional", status: "active",
    checkout: { provider: "stripe", monthly: true, sixMonth: true, yearly: true },
    ...(prices ? { prices } : {}),
    limits: {}, permissions: [], createdAt: "2026-11-28T00:00:00.000Z", updatedAt: "2026-11-28T00:00:00.000Z",
  };
}

function renderCheckout() {
  return render(
    <MemoryRouter initialEntries={["/checkout?plan=professional&cycle=monthly"]}>
      <Routes>
        <Route path="/checkout" element={<CheckoutPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

/** Auditoria Qwen (e): sem preço vindo da API, não dá para confirmar a cobrança. */
describe("CheckoutPage: confirmar só com preço publicado pela API", () => {
  beforeEach(() => listPlansMock.mockReset());

  it("cliente logado: 'Confirmar e ir para pagamento' fica desabilitado sem preço", async () => {
    authState.value = { loading: false, isAuthenticated: true, user: { id: "u1", tenantId: "tenant_test" } };
    listPlansMock.mockResolvedValue([plan()]);
    renderCheckout();
    expect(await screen.findByRole("button", { name: /Confirmar e ir para pagamento/u })).toBeDisabled();
  });

  it("cliente logado: com preço o botão fica habilitado", async () => {
    authState.value = { loading: false, isAuthenticated: true, user: { id: "u1", tenantId: "tenant_test" } };
    listPlansMock.mockResolvedValue([plan({ monthly: 24990, sixMonth: 127440, yearly: 209880 })]);
    renderCheckout();
    expect(await screen.findByRole("button", { name: /Confirmar e ir para pagamento/u })).toBeEnabled();
  });

  it("visitante: 'Começar teste grátis' fica desabilitado sem preço", async () => {
    authState.value = { loading: false, isAuthenticated: false, user: null };
    listPlansMock.mockResolvedValue([plan()]);
    renderCheckout();
    expect(await screen.findByRole("button", { name: /Começar teste grátis/u })).toBeDisabled();
  });
});
