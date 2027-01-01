import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";

import { PlanChangeDialog } from "./PlanChangeDialog";
import { PlanChangeNotice } from "./PlanChangeNotice";

const client = vi.hoisted(() => ({ previewPlanChange: vi.fn(), changePlan: vi.fn(), undoPlanChange: vi.fn(), reconcilePayment: vi.fn(), getPlanChange: vi.fn() }));
vi.mock("@/services/billing/billing-api-client", () => ({ BillingApiClient: client }));
vi.mock("@/contexts/company-zone", () => ({ useCompanyZone: () => "America/Sao_Paulo" }));
vi.mock("@/features/billing/useSubscription", () => ({
  useSubscription: () => ({ billingScope: escopo, buildPreview: () => ({ unlockedFeatures: [], lostFeatures: [{ id: "x", label: "Recurso X" }] }) }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const escopo = { tenantId: "t-1", companyId: "c-1" };
const atual = { planCode: "professional", interval: "monthly" } as const;
const business = { planCode: "business", interval: "monthly" } as const;
const cotacao = (extra: object = {}) => ({
  ...business, timing: "now", amountNowCents: 13_333, creditLeftCents: 0, recurringCents: 39_990, currency: "brl", effectiveAt: null,
  nextChargeAt: "2027-01-16T12:00:00.000Z", prorationDate: 1_798_300_000, replacesScheduled: false, limits: [], ...extra,
});
const abrir = (target: { planCode: "starter" | "business"; interval: "monthly" } = business) => {
  const fechar = vi.fn();
  renderWithClient(<PlanChangeDialog open onOpenChange={fechar} current={atual} target={target} />);
  return fechar;
};
/** O formatador de moeda usa espaço que não quebra. */
const texto = () => document.body.textContent!.replace(/\u00a0/gu, " ");

beforeEach(() => { for (const mock of Object.values(client)) mock.mockReset(); });

describe("trocar de plano", () => {
  it("mostra quanto paga agora e depois, e confirma exatamente esse valor", async () => {
    client.previewPlanChange.mockResolvedValue(cotacao());
    client.changePlan.mockResolvedValue({ ...business, outcome: "applied" });
    const user = userEvent.setup();
    abrir();
    const botao = await screen.findByRole("button", { name: /Pagar R\$\s133,33 e trocar/u });
    expect(texto()).toContain("R$ 399,90");
    expect(texto()).toContain("por mês, a partir de 16/01/2027");
    await expectNoAxeViolations(document.body);
    await user.click(botao);
    expect(await screen.findByText(/Agora vale Avançado, cobrança mensal/u)).toBeInTheDocument();
    expect(client.changePlan).toHaveBeenCalledExactlyOnceWith({ ...escopo, ...business, amountNowCents: 13_333, prorationDate: 1_798_300_000 });
  });

  it("o que já estava pago vale mais que o plano novo: mostra o crédito que sobra", async () => {
    client.previewPlanChange.mockResolvedValue(cotacao({ amountNowCents: 0, creditLeftCents: 79_338 }));
    abrir();
    expect(await screen.findByRole("button", { name: "Trocar agora" })).toBeEnabled();
    expect(texto()).toContain("Sobram R$ 793,38: crédito para as próximas cobranças.");
  });

  it("sem sobra, não fala em crédito", async () => {
    client.previewPlanChange.mockResolvedValue(cotacao());
    abrir();
    await screen.findByRole("button", { name: /e trocar/u });
    expect(texto()).not.toContain("crédito");
  });

  it("pagamento por concluir (recusa ou confirmação do banco): diz que o plano atual continua e dá o link", async () => {
    client.previewPlanChange.mockResolvedValue(cotacao());
    client.changePlan.mockResolvedValue({ ...business, outcome: "payment_required", payUrl: "https://invoice.stripe.com/i/1", amountCents: 13_333, expiresAt: "2026-12-27T12:00:00.000Z" });
    const user = userEvent.setup();
    abrir();
    await user.click(await screen.findByRole("button", { name: /e trocar/u }));
    expect(await screen.findByText(/foi recusado ou o banco pediu a sua confirmação. Você continua no plano atual/u)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Falta confirmar o pagamento" })).toBeInTheDocument();
    expect(texto()).toContain("confirme no banco ou use outro cartão");
    expect(screen.getByRole("link", { name: "Concluir pagamento" })).toHaveAttribute("href", "https://invoice.stripe.com/i/1");
    expect(screen.queryByText("Plano trocado")).toBeNull();
  });

  it("descer: mostra a data, o que ajustar e que nada é apagado", async () => {
    const starter = { planCode: "starter", interval: "monthly" } as const;
    client.previewPlanChange.mockResolvedValue(cotacao({
      ...starter, timing: "next_period", amountNowCents: 0, prorationDate: null, effectiveAt: "2027-01-16T12:00:00.000Z", limits: [{ key: "users", used: 3, limit: 1 }],
    }));
    client.changePlan.mockResolvedValue({ ...starter, outcome: "scheduled", effectiveAt: "2027-01-16T12:00:00.000Z" });
    const user = userEvent.setup();
    abrir(starter);
    const botao = await screen.findByRole("button", { name: "Trocar em 16/01/2027" });
    expect(screen.getByRole("note")).toHaveTextContent(/permite 1 e hoje são 3. Desative 2 em Usuários.*Nada é apagado/u);
    expect(texto()).toContain("você pode desistir. O período já pago não é devolvido");
    await user.click(botao);
    expect(await screen.findByText(/passa a valer em 16\/01\/2027/u)).toBeInTheDocument();
    expect(client.changePlan).toHaveBeenCalledWith({ ...escopo, ...starter, amountNowCents: 0 });
  });

  it("valor mudou: mostra o motivo, busca o valor de novo e não diz que trocou", async () => {
    client.previewPlanChange.mockResolvedValueOnce(cotacao()).mockResolvedValue(cotacao({ amountNowCents: 13_000 }));
    client.changePlan.mockRejectedValue(new ApiError({ httpStatus: 409, code: "conflict", message: "O valor mudou desde que foi mostrado." }));
    const user = userEvent.setup();
    abrir();
    await user.click(await screen.findByRole("button", { name: /133,33/u }));
    expect(await screen.findByRole("alert")).toHaveTextContent("O valor mudou desde que foi mostrado.");
    expect(await screen.findByRole("button", { name: /130,00/u })).toBeEnabled();
    expect(screen.queryByText("Plano trocado")).toBeNull();
  });
});

describe("troca em andamento", () => {
  const status = { changeable: true, reason: null, message: null, current: atual, scheduled: null, pending: null, endsAt: null, renewal: null, subscribe: null, notices: [] };

  it("marcada: mostra a data e deixa desistir", async () => {
    client.undoPlanChange.mockResolvedValue(status);
    const user = userEvent.setup();
    const { container } = renderWithClient(<PlanChangeNotice scope={escopo} status={{ ...status, scheduled: { ...business, effectiveAt: "2027-01-16T12:00:00.000Z" } }} />);
    expect(screen.getByText(/passa a valer em 16\/01\/2027/u)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "Desistir da troca" }));
    await waitFor(() => expect(client.undoPlanChange).toHaveBeenCalledWith(escopo));
  });

  it("marcada e esperando a contestação: diz o que acontece, sem data, e deixa desistir", () => {
    renderWithClient(<PlanChangeNotice scope={escopo} status={{ ...status, scheduled: { ...business, effectiveAt: "2027-01-16T12:00:00.000Z", waitsDispute: true } }} />);
    expect(texto()).toContain("espera a contestação no banco terminar");
    expect(texto()).not.toContain("16/01/2027");
    expect(screen.getByRole("button", { name: "Desistir da troca" })).toBeEnabled();
  });

  it("esperando pagamento: valor, prazo e link; sem troca, não aparece", () => {
    const pending = { ...business, amountCents: 13_333, expiresAt: "2026-12-27T12:00:00.000Z", payUrl: "https://invoice.stripe.com/i/1" };
    const { unmount } = renderWithClient(<PlanChangeNotice scope={escopo} status={{ ...status, pending }} />);
    expect(texto()).toContain("falta pagar R$ 133,33 até 27/12/2026 09:00");
    expect(screen.getByRole("link", { name: "Pagar agora" })).toHaveAttribute("href", pending.payUrl);
    unmount();
    renderWithClient(<PlanChangeNotice scope={escopo} status={status} />);
    expect(screen.queryByRole("heading")).toBeNull();
  });
});

describe("conferir o pagamento da troca", () => {
  const esperando = {
    changeable: true, reason: null, message: null, current: atual, scheduled: null, endsAt: null, renewal: null, subscribe: null, notices: [],
    pending: { ...business, amountCents: 13_333, expiresAt: "2026-12-27T12:00:00.000Z", payUrl: "https://invoice.stripe.com/i/1" },
  };

  it.each([
    ["pago", { current: business, pending: null }, "success", "Pagamento confirmado. O plano novo já vale."],
    ["ainda em aberto", {}, "info", "A Stripe ainda não confirmou o pagamento. Tente de novo em alguns minutos."],
    ["prazo vencido", { pending: null }, "info", "O prazo para pagar terminou. O plano atual continua, sem cobrança."],
  ] as const)("relê a Stripe e diz o que achou: %s", async (_caso, agora, tipo, mensagem) => {
    client.reconcilePayment.mockResolvedValue({ reconciled: false, paymentStatus: "paid" });
    client.getPlanChange.mockResolvedValue({ ...esperando, ...agora });
    const user = userEvent.setup();
    renderWithClient(<PlanChangeNotice status={esperando} scope={escopo} />);
    await user.click(screen.getByRole("button", { name: "Conferir pagamento" }));
    await waitFor(() => expect(toast[tipo]).toHaveBeenCalledWith(mensagem));
    expect(client.reconcilePayment).toHaveBeenCalledExactlyOnceWith(escopo);
  });

  it("troca só marcada não tem pagamento a conferir", () => {
    renderWithClient(<PlanChangeNotice status={{ ...esperando, pending: null, scheduled: { ...business, effectiveAt: "2027-01-16T12:00:00.000Z" } }} scope={escopo} />);
    expect(screen.queryByRole("button", { name: "Conferir pagamento" })).toBeNull();
  });
});
