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

function renderCheckout(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/checkout" element={<CheckoutPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

/** Fonte única de preço (A01): o checkout mostra o preço publicado pela API. */
describe("CheckoutPage: preço vem de /api/billing/plans", () => {
  beforeEach(() => {
    listPlansMock.mockReset();
  });

  it("mostra o valor que a API devolveu para o plano e o ciclo", async () => {
    listPlansMock.mockResolvedValue([{
      id: "plan_professional", code: "professional", name: "Professional", status: "active",
      checkout: { provider: "stripe", monthly: true, sixMonth: true, yearly: true },
      prices: { monthly: 4321, sixMonth: 20000, yearly: 40000 },
      limits: {}, permissions: [], createdAt: "2026-11-28T00:00:00.000Z", updatedAt: "2026-11-28T00:00:00.000Z",
    }]);

    renderCheckout("/checkout?plan=professional&cycle=monthly");

    expect(await screen.findByText(/R\$\s*43,21/u)).toBeInTheDocument();
    expect(screen.queryByText(/R\$\s*249,90/u)).not.toBeInTheDocument();
  });
});
