import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { preencher } from "@/test/preencher";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/ApiError";
import { CheckoutPage } from "./CheckoutPage";
import type { CheckoutRepository } from "@/services/billing/CheckoutRepository";

const repoMock: CheckoutRepository = {
  createSession: vi.fn(),
  createPublicSession: vi.fn(),
  requestTrialCode: vi.fn(),
};

const listPlansMock = vi.fn();
const assignMock = vi.fn();
let authState: {
  loading: boolean;
  isAuthenticated: boolean;
  user: null | { tenantId: string };
} = { loading: false, isAuthenticated: false, user: null };

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => authState,
}));

vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({
    tenant: {
      company: { id: "company_test" },
      workspace: { id: "tenant_test" },
    },
  }),
}));

vi.mock("@/services/billing/CheckoutRepository", () => ({
  getCheckoutRepository: () => repoMock,
}));

vi.mock("@/services/billing/billing-api-client", () => ({
  BillingApiClient: {
    listPlans: (...args: unknown[]) => listPlansMock(...args),
  },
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

async function fillPublicCheckoutForm() {
  const user = userEvent.setup();
  await preencher(user, await screen.findByLabelText("Seu nome"), "Leandro Prado");
  await preencher(user, screen.getByLabelText("E-mail de acesso"), "cliente@example.com");
  await preencher(user, screen.getByLabelText("Nome da empresa"), "DZ23 Teste");
  await preencher(user, screen.getByLabelText("CNPJ da empresa ou seu CPF"), "11.222.333/0001-81");
  await user.click(screen.getByLabelText(/Li e aceito os Termos de Uso/));
  await user.click(screen.getByLabelText(/Li e aceito a Política de Privacidade/));
  return user;
}

async function comecarTeste(user: ReturnType<typeof userEvent.setup>) {
  vi.mocked(repoMock.requestTrialCode).mockResolvedValue({ verificationId: "3f0e7c52-6f0b-4d0e-9a51-0c8a6b1f2d10", expiresAt: "2026-12-25T12:15:00.000Z" });
  await user.click(screen.getByRole("button", { name: "Começar teste grátis" }));
  await preencher(user, await screen.findByLabelText("Código de 6 números"), "123456");
  await user.click(screen.getByRole("button", { name: "Confirmar código e começar" }));
}

describe("CheckoutPage public checkout", () => {
  beforeAll(() => {
    const currentLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...currentLocation,
        origin: "https://app.dz23.com.br",
        assign: assignMock,
      },
    });
  });

  beforeEach(() => {
    vi.mocked(repoMock.createSession).mockReset();
    vi.mocked(repoMock.createPublicSession).mockReset();
    listPlansMock.mockReset();
    assignMock.mockReset();
    authState = { loading: false, isAuthenticated: false, user: null };
  });

  it("creates a 14-day Starter trial through Stripe without asking for a card", async () => {
    listPlansMock.mockResolvedValue([{
      id: "plan_starter", code: "starter", name: "Starter", status: "active",
      checkout: { provider: "stripe", monthly: true, yearly: true, providers: [{ provider: "stripe", monthly: true, yearly: true }] },
      prices: { monthly: 14990, sixMonth: 76740, yearly: 125880 },
      limits: {}, permissions: [], createdAt: "2026-08-14T00:00:00.000Z", updatedAt: "2026-08-14T00:00:00.000Z",
    }]);
    vi.mocked(repoMock.createPublicSession).mockResolvedValue({
      checkoutUrl: "https://checkout.stripe.example/starter-trial", provider: "stripe", sessionId: "starter_trial",
    });

    renderCheckout("/checkout?plan=starter&cycle=monthly");

    expect(
      await screen.findByText(
        "Sem cartão para começar. Depois do teste, o plano custa R$ 149,90 por ciclo mensal, se você decidir assinar.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Telefone (opcional)")).toBeInTheDocument();
    expect(screen.queryByText(/WhatsApp comercial/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/vendas|vendedor|contato comercial|falar com/i)).not.toBeInTheDocument();

    const user = await fillPublicCheckoutForm();
    await comecarTeste(user);

    await waitFor(() => {
      expect(repoMock.createPublicSession).toHaveBeenCalledWith(expect.objectContaining({
        ownerName: "Leandro Prado", ownerEmail: "cliente@example.com", companyName: "DZ23 Teste",
        planCode: "starter", interval: "monthly", provider: "stripe",
        document: "11.222.333/0001-81", trialVerification: { id: "3f0e7c52-6f0b-4d0e-9a51-0c8a6b1f2d10", code: "123456" },
      }));
    });
    expect(repoMock.requestTrialCode).toHaveBeenCalledWith({ ownerEmail: "cliente@example.com", document: "11.222.333/0001-81" });
    expect(assignMock).toHaveBeenCalledWith("https://checkout.stripe.example/starter-trial");
  });

  it("creates a paid public checkout session without sales handoff", async () => {
    listPlansMock.mockResolvedValue([
      {
        id: "plan_professional",
        code: "professional",
        name: "Professional",
        status: "active",
        checkout: {
          provider: "stripe",
          monthly: true,
          yearly: true,
          providers: [
            { provider: "stripe", monthly: true, yearly: true },
          ],
        },
        prices: { monthly: 24990, sixMonth: 127440, yearly: 209880 },
        limits: {},
        permissions: [],
        createdAt: "2026-07-13T00:00:00.000Z",
        updatedAt: "2026-07-13T00:00:00.000Z",
      },
    ]);
    vi.mocked(repoMock.createPublicSession).mockResolvedValue({
      checkoutUrl: "https://checkout.stripe.example/session",
      provider: "stripe",
      sessionId: "session_test",
    });

    renderCheckout("/checkout?plan=professional&cycle=monthly");

    const user = await fillPublicCheckoutForm();
    await comecarTeste(user);

    await waitFor(() => {
      expect(repoMock.createPublicSession).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerName: "Leandro Prado",
          ownerEmail: "cliente@example.com",
          companyName: "DZ23 Teste",
          planCode: "professional",
          interval: "monthly",
          provider: "stripe",
        }),
      );
    });
    expect(assignMock).toHaveBeenCalledWith("https://checkout.stripe.example/session");
  });

  describe("teste grátis indisponível", () => {
    const planos = [{
      id: "plan_starter", code: "starter", name: "Starter", status: "active",
      checkout: { provider: "stripe", monthly: true, yearly: true, providers: [{ provider: "stripe", monthly: true, yearly: true }] },
      prices: { monthly: 14990, sixMonth: 76740, yearly: 125880 },
      limits: {}, permissions: [], createdAt: "2026-08-14T00:00:00.000Z", updatedAt: "2026-08-14T00:00:00.000Z",
    }];

    it("o aviso é neutro e a pessoa segue contratando sem teste", async () => {
      listPlansMock.mockResolvedValue(planos);
      vi.mocked(repoMock.createPublicSession)
        .mockRejectedValueOnce(new ApiError({ code: "conflict", httpStatus: 409, message: "x", details: { serverCode: "BILLING_TRIAL_NOT_AVAILABLE" } }))
        .mockResolvedValueOnce({ checkoutUrl: "https://checkout.stripe.example/pago", provider: "stripe", sessionId: "s" });
      renderCheckout("/checkout?plan=starter&cycle=monthly");
      const user = await fillPublicCheckoutForm();
      await comecarTeste(user);

      const aviso = await screen.findByRole("alert");
      expect(aviso).toHaveTextContent(/não está disponível para estes dados.*contratar agora, sem teste/u);
      expect(aviso).not.toHaveTextContent(/já (existe|possui|usou|foi)|cadastrad/iu);
      expect(screen.queryByRole("link", { name: "Entrar" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Contratar agora, sem teste" }));
      await waitFor(() => expect(assignMock).toHaveBeenCalledWith("https://checkout.stripe.example/pago"));
      const pedido = vi.mocked(repoMock.createPublicSession).mock.calls[1]![0];
      expect(pedido).toMatchObject({ trial: false });
      expect(pedido).not.toHaveProperty("document");
      expect(pedido).not.toHaveProperty("trialVerification");
    });

    it("quem já é cliente e confirmou o e-mail lê que já tem acesso, com os caminhos para entrar", async () => {
      listPlansMock.mockResolvedValue(planos);
      vi.mocked(repoMock.createPublicSession).mockRejectedValueOnce(new ApiError({
        code: "conflict", httpStatus: 409, message: "x", details: { serverCode: "BILLING_ONBOARDING_EMAIL_ALREADY_REGISTERED" },
      }));
      renderCheckout("/checkout?plan=starter&cycle=monthly");
      await comecarTeste(await fillPublicCheckoutForm());

      expect(await screen.findByRole("alert")).toHaveTextContent(/Este e-mail já possui acesso ao DZ23/u);
      expect(screen.getByRole("link", { name: "Entrar" })).toHaveAttribute("href", "/auth/login");
      expect(screen.getByRole("link", { name: "Recuperar senha" })).toHaveAttribute("href", "/auth/forgot-password");
    });

    it("sem documento não pede código; contratar sem teste não exige documento", async () => {
      listPlansMock.mockResolvedValue(planos);
      vi.mocked(repoMock.requestTrialCode).mockClear();
      vi.mocked(repoMock.createPublicSession).mockResolvedValue({ checkoutUrl: "https://checkout.stripe.example/pago", provider: "stripe", sessionId: "s" });
      renderCheckout("/checkout?plan=starter&cycle=monthly");
      const user = await fillPublicCheckoutForm();
      await user.clear(screen.getByLabelText("CNPJ da empresa ou seu CPF"));
      await user.click(screen.getByRole("button", { name: "Começar teste grátis" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Informe o CNPJ da empresa ou o seu CPF para o teste grátis.");
      expect(repoMock.requestTrialCode).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Contratar agora, sem teste" }));
      await waitFor(() => expect(repoMock.createPublicSession).toHaveBeenCalledOnce());
    });
  });

  it("requires explicit confirmation before creating an authenticated paid charge", async () => {
    authState = { loading: false, isAuthenticated: true, user: { tenantId: "tenant_test" } };
    listPlansMock.mockResolvedValue([
      {
        id: "plan_professional",
        code: "professional",
        name: "Professional",
        status: "active",
        checkout: {
          provider: "stripe",
          monthly: true,
          yearly: true,
          providers: [
            { provider: "stripe", monthly: true, yearly: true },
          ],
        },
        prices: { monthly: 24990, sixMonth: 127440, yearly: 209880 },
        limits: {},
        permissions: [],
        createdAt: "2026-07-13T00:00:00.000Z",
        updatedAt: "2026-07-13T00:00:00.000Z",
      },
    ]);
    vi.mocked(repoMock.createSession).mockResolvedValue({
      checkoutUrl: "https://checkout.stripe.example/authenticated-session",
      provider: "stripe",
      sessionId: "session_authenticated",
    });

    renderCheckout("/checkout?plan=professional&cycle=monthly");

    expect(await screen.findByText("Revise antes de gerar a cobrança")).toBeInTheDocument();
    expect(screen.getByText(/Abrir ou atualizar esta página não gera uma nova cobrança/)).toBeInTheDocument();
    expect(repoMock.createSession).not.toHaveBeenCalled();
    expect(assignMock).not.toHaveBeenCalled();

    // Pagamento só pelo Stripe (D10): não há seletor de forma de pagamento.
    expect(screen.queryByText("Forma de pagamento")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Confirmar e ir para pagamento" }));

    await waitFor(() => expect(repoMock.createSession).toHaveBeenCalledTimes(1));
    expect(repoMock.createSession).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: "tenant_test",
      companyId: "company_test",
      planCode: "professional",
      interval: "monthly",
      provider: "stripe",
    }));
    expect(assignMock).toHaveBeenCalledWith("https://checkout.stripe.example/authenticated-session");
  });

  it("keeps an authenticated user out of the public Starter signup flow", async () => {
    authState = { loading: false, isAuthenticated: true, user: { tenantId: "tenant_test" } };
    listPlansMock.mockResolvedValue([{
      id: "plan_starter", code: "starter", name: "Starter", status: "active",
      checkout: { provider: "stripe", monthly: true, yearly: true, providers: [{ provider: "stripe", monthly: true, yearly: true }] },
      prices: { monthly: 24990, sixMonth: 127440, yearly: 209880 },
      limits: {}, permissions: [], createdAt: "2026-08-14T00:00:00.000Z", updatedAt: "2026-08-14T00:00:00.000Z",
    }]);

    renderCheckout("/checkout?plan=starter&cycle=monthly");

    expect(await screen.findByText("Revise antes de gerar a cobrança")).toBeInTheDocument();
    // Quem já é cliente não ganha outro teste grátis (D19 vale para a conta nova).
    expect(screen.queryByText(/dias grátis/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("E-mail de acesso")).not.toBeInTheDocument();
  });

  it("does not offer human handoff when paid checkout creation fails", async () => {
    listPlansMock.mockResolvedValue([
      {
        id: "plan_professional",
        code: "professional",
        name: "Professional",
        status: "active",
        checkout: { provider: "stripe", monthly: true, yearly: true },
        prices: { monthly: 24990, sixMonth: 127440, yearly: 209880 },
        limits: {},
        permissions: [],
        createdAt: "2026-07-13T00:00:00.000Z",
        updatedAt: "2026-07-13T00:00:00.000Z",
      },
    ]);
    vi.mocked(repoMock.createPublicSession).mockRejectedValue(new Error("CHECKOUT_UNAVAILABLE"));

    renderCheckout("/checkout?plan=professional&cycle=monthly");

    const user = await fillPublicCheckoutForm();
    await comecarTeste(user);

    expect(await screen.findByText("Checkout temporariamente indisponível para este plano. Tente novamente em instantes ou escolha outro ciclo.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirmar código e começar" })).toBeInTheDocument();
    expect(screen.queryByText(/vendas|vendedor|contato comercial|pedir suporte|enviar e-mail/i)).not.toBeInTheDocument();
    expect(assignMock).not.toHaveBeenCalled();
  });

  it("keeps Enterprise checkout fail-closed and offers an assisted commercial path", async () => {
    listPlansMock.mockResolvedValue([
      {
        id: "plan_enterprise",
        code: "enterprise",
        name: "Enterprise",
        status: "active",
        checkout: { provider: "stripe", monthly: false, yearly: false },
        prices: { monthly: 24990, sixMonth: 127440, yearly: 209880 },
        limits: {},
        permissions: [],
        createdAt: "2026-07-13T00:00:00.000Z",
        updatedAt: "2026-07-13T00:00:00.000Z",
      },
    ]);

    renderCheckout("/checkout?plan=enterprise&cycle=monthly");

    expect(await screen.findByText("Vamos preparar seu plano Performance")).toBeInTheDocument();
    expect(screen.getByText(/dimensionamento de usuários, integrações, implantação e SLA/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Falar com especialista" })).toHaveAttribute(
      "href",
      expect.stringContaining("wa.me/5561981003000"),
    );
    expect(screen.getByRole("link", { name: "Solicitar por e-mail" })).toHaveAttribute(
      "href",
      expect.stringContaining("mailto:contato@dz23.com.br"),
    );
    expect(repoMock.createPublicSession).not.toHaveBeenCalled();
  });
});
