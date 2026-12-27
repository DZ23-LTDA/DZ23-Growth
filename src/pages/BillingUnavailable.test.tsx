import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/ApiError";
import { CheckoutPage } from "./CheckoutPage";
import { LandingPage } from "./LandingPage";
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
vi.mock("@/lib/api", () => ({ apiRequest: vi.fn() }));

function indisponivel() {
  return new ApiError({
    code: "server",
    httpStatus: 503,
    message: "Billing plans are unavailable.",
    details: { code: "BILLING_PLANS_UNAVAILABLE" },
  });
}

const contato = /wa\.me|mailto:/u;

/**
 * Diagnóstico de billing (A05): com GET /api/billing/plans em 503 a tela diz
 * que a contratação online está fora agora, oferece tentar de novo e um
 * contato — e não mostra preço nenhum.
 */
describe("contratação com /api/billing/plans em 503", () => {
  beforeEach(() => {
    listPlansMock.mockReset();
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("checkout: mensagem, botão Tentar de novo, contato e nenhum preço", async () => {
    listPlansMock.mockRejectedValue(indisponivel());
    render(
      <MemoryRouter initialEntries={["/checkout?plan=business&cycle=yearly"]}>
        <Routes><Route path="/checkout" element={<CheckoutPage />} /></Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Contratação online indisponível agora" })).toBeInTheDocument();
    const tentar = screen.getByRole("button", { name: "Tentar de novo" });
    expect(screen.getAllByRole("link").some((link) => contato.test(link.getAttribute("href") ?? ""))).toBe(true);
    expect(document.body.textContent ?? "").not.toMatch(/R\$\s*\d/u);
    expect(repoMock.createPublicSession).not.toHaveBeenCalled();

    listPlansMock.mockClear();
    await userEvent.setup().click(tentar);
    await waitFor(() => expect(listPlansMock).toHaveBeenCalledOnce());
  });

  it("landing: a seção de preços mostra o aviso, Tentar de novo e contato, sem preço", async () => {
    listPlansMock.mockRejectedValue(indisponivel());
    render(<MemoryRouter><LandingPage /></MemoryRouter>);

    const secao = document.getElementById("precos")!;
    expect(await within(secao).findByText("Contratação online indisponível agora")).toBeInTheDocument();
    const tentar = within(secao).getByRole("button", { name: "Tentar de novo" });
    expect(within(secao).getAllByRole("link").some((link) => contato.test(link.getAttribute("href") ?? ""))).toBe(true);
    expect(secao.textContent ?? "").not.toMatch(/R\$\s*\d/u);

    listPlansMock.mockClear();
    listPlansMock.mockResolvedValue([]);
    await userEvent.setup().click(tentar);
    await waitFor(() => expect(listPlansMock).toHaveBeenCalledOnce());
  });
});
