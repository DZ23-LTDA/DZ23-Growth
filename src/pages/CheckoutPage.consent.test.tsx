import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LEGAL_DOCUMENT_VERSIONS, PLAN_PRICES_CENTS } from "@matrix";
import { preencher } from "@/test/preencher";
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

async function preencherDados() {
  const user = userEvent.setup();
  await preencher(user, await screen.findByLabelText("Seu nome"), "Dona Teste");
  await preencher(user, screen.getByLabelText("E-mail de acesso"), "dona@example.com");
  await preencher(user, screen.getByLabelText("Nome da empresa"), "Empresa Teste");
  await preencher(user, screen.getByLabelText("CNPJ da empresa ou seu CPF"), "529.982.247-25");
  return user;
}

async function comecarTeste(user: ReturnType<typeof userEvent.setup>) {
  vi.mocked(repoMock.requestTrialCode).mockResolvedValue({ verificationId: "3f0e7c52-6f0b-4d0e-9a51-0c8a6b1f2d10", expiresAt: "2026-12-25T12:15:00.000Z" });
  await user.click(screen.getByRole("button", { name: "Começar teste grátis" }));
  await preencher(user, await screen.findByLabelText("Código de 6 números"), "123456");
  await user.click(screen.getByRole("button", { name: "Confirmar código e começar" }));
}

/** Consentimento do checkout (A03). */
describe("CheckoutPage: aceite dos termos e da privacidade", () => {
  beforeEach(() => {
    vi.mocked(repoMock.createPublicSession).mockReset();
    listPlansMock.mockReset();
    listPlansMock.mockResolvedValue([{
      id: "plan_business", code: "business", name: "Business", status: "active",
      checkout: { provider: "stripe", monthly: true, sixMonth: true, yearly: true },
      prices: { ...PLAN_PRICES_CENTS.business },
      limits: {}, permissions: [], createdAt: "2026-11-28T00:00:00.000Z", updatedAt: "2026-11-28T00:00:00.000Z",
    }]);
  });

  it("os dois aceites são caixas obrigatórias, com id, name e rótulo", async () => {
    renderCheckout("/checkout?plan=business&cycle=yearly");
    const termos = await screen.findByLabelText(/termos/i);
    const privacidade = screen.getByLabelText(/privacidade/i);

    expect(termos).toBeRequired();
    expect(termos).toHaveAttribute("id", "aceite-termos");
    expect(termos).toHaveAttribute("name", "aceite-termos");
    expect(privacidade).toBeRequired();
    expect(privacidade).toHaveAttribute("id", "aceite-privacidade");
    expect(privacidade).toHaveAttribute("name", "aceite-privacidade");
  });

  it("enviar sem o aceite não chama a API e liga o erro às caixas", async () => {
    renderCheckout("/checkout?plan=business&cycle=yearly");
    const user = await preencherDados();
    await user.click(screen.getByRole("button", { name: "Começar teste grátis" }));

    const erro = await screen.findByRole("alert");
    expect(erro).toHaveTextContent(/Termos de Uso e a Política de Privacidade/u);
    const termos = screen.getByLabelText(/termos/i);
    expect(termos.getAttribute("aria-describedby") ?? "").toContain(erro.id);
    expect(termos).toHaveAttribute("aria-invalid", "true");
    expect(repoMock.createPublicSession).not.toHaveBeenCalled();
  });

  it("com o aceite envia consents com as versões publicadas e o momento do aceite", async () => {
    vi.mocked(repoMock.createPublicSession).mockResolvedValue({
      checkoutUrl: "https://checkout.stripe.example/x", provider: "stripe", sessionId: "cs_x",
    });
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, origin: "https://app.dz23.com.br", assign: vi.fn() },
    });
    renderCheckout("/checkout?plan=business&cycle=yearly");
    const user = await preencherDados();
    await user.click(screen.getByLabelText(/termos/i));
    await user.click(screen.getByLabelText(/privacidade/i));
    await comecarTeste(user);

    await waitFor(() => expect(repoMock.createPublicSession).toHaveBeenCalledOnce());
    const pedido = vi.mocked(repoMock.createPublicSession).mock.calls[0]![0] as unknown as Record<string, unknown>;
    expect(pedido.consents).toEqual({
      termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
      privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
      acceptedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
    });
    expect(pedido).not.toHaveProperty("termsAccepted");
    expect(pedido).not.toHaveProperty("privacyAccepted");
  });
});
