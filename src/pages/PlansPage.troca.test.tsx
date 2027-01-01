import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { buttonVariants } from "@/components/ui/button.variants";
import { renderWithClient } from "@/features/catalog/test-utils";

import { normalizeMePayload } from "@/services/auth/auth-mappers";

import { FEATURE_MATRIX } from "@matrix";

import { PlansPage } from "./PlansPage";

const client = vi.hoisted(() => ({ getPlanChange: vi.fn(), previewPlanChange: vi.fn(), getPausedGeneration: vi.fn(), stopRenewal: vi.fn() }));
/** A pessoa como a tela a recebe do `/me` do servidor. */
const doServidor = (effectiveRole: string, permissions: string[]) => normalizeMePayload({ effectiveRole, user: { userId: "u-1" }, permissions }).user;
const pessoa = { atual: doServidor("tenant_owner", ["company:read", "billing:read", "billing:manage"]) };
const reconcilePayment = vi.hoisted(() => vi.fn());
const licenca = vi.hoisted(() => ({ licenseStatus: null as object | null, features: [] as object[], limits: null as object | null }));
vi.mock("@/services/billing/billing-api-client", () => ({ BillingApiClient: client }));
vi.mock("@/config/runtime", async (original) => {
  const actual = await original<typeof import("@/config/runtime")>();
  return { ...actual, runtime: { ...actual.runtime, USE_REST_API: true } };
});
vi.mock("@/contexts/company-zone", () => ({ useCompanyZone: () => "America/Sao_Paulo" }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: pessoa.atual }) }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "c-1" } } }) }));
vi.mock("@/features/billing/checkoutEligibility", async (original) => ({
  ...(await original<typeof import("@/features/billing/checkoutEligibility")>()), getCheckoutAvailability: () => "available",
}));
vi.mock("@/features/billing/useSubscription", () => ({
  useSubscription: () => ({
    subscription: { planId: "professional", seats: 1 }, loading: false, licenseState: "active", licenseError: null, ...licenca,
    billingPlans: [], reconcilePayment, createPortalSession: vi.fn(), billingScope: { tenantId: "t-1", companyId: "c-1" },
    buildPreview: () => ({ unlockedFeatures: [], lostFeatures: [] }),
  }),
}));

const estado = (extra: object = {}) => ({
  changeable: true, reason: null, message: null, current: { planCode: "professional", interval: "monthly" }, scheduled: null, pending: null, endsAt: null, renewal: null, subscribe: null, notices: [], ...extra,
});
const Onde = () => { const { pathname, search } = useLocation(); return <output aria-label="endereço">{pathname + search}</output>; };
const abrir = () => renderWithClient(<><PlansPage /><Onde /></>, "/planos");
const endereco = () => screen.getByLabelText("endereço").textContent;

beforeEach(() => {
  for (const mock of Object.values(client)) mock.mockReset();
  Object.assign(licenca, { licenseStatus: null, features: [], limits: null });
  client.getPausedGeneration.mockResolvedValue({ paused: false, pausedAt: null, resumedAt: null, items: [] });
  client.previewPlanChange.mockReturnValue(new Promise(() => {}));
});

describe("situação da licença em português simples", () => {
  beforeEach(() => { client.getPlanChange.mockResolvedValue(estado()); });
  const cartao = async () => (await screen.findByText("Licença atual")).closest("section")!;

  it("pagamento devolvido ou contestado: diz o motivo, sem o código", async () => {
    licenca.licenseStatus = { allowed: false, status: "suspended", reasonCode: "BILLING_LICENSE_PAYMENT_REVERSED" };
    abrir();
    expect(await cartao()).toHaveTextContent("Status: Ativa (um pagamento foi devolvido ou está em contestação no banco)");
    expect(document.body).not.toHaveTextContent(/BILLING_/u);
  });

  it("código que a tela não conhece não aparece", async () => {
    licenca.licenseStatus = { allowed: false, status: "suspended", reasonCode: "BILLING_LICENSE_NOVO_CODIGO" };
    licenca.features = [{ featureKey: "chave_nova", allowed: true }];
    licenca.limits = { limits: { chaveNova: 3 } };
    abrir();
    expect(await cartao()).toHaveTextContent(/Outro limite.*Outro recurso/u);
    expect(document.body).not.toHaveTextContent(/BILLING_|chave_?nova/iu);
  });

  it("limites e recursos aparecem pelo nome", async () => {
    const [primeiro, segundo] = FEATURE_MATRIX;
    licenca.features = [{ featureKey: primeiro!.key, allowed: true }, { featureKey: segundo!.key, allowed: false }];
    abrir();
    const texto = (await cartao()).textContent!;
    for (const nome of ["Usuários", "Empresas", "Contatos", "Automações", "Chamadas da API por mês", "Armazenamento (GB)", primeiro!.label, segundo!.label]) expect(texto).toContain(nome);
    expect(texto).not.toMatch(/seats|companies|contacts|automations|apiCallsPerMonth|storageGb/u);
    expect(texto).not.toContain(primeiro!.key);
  });

  it("os botões do rodapé são os do sistema, com o efeito de cursor deles", async () => {
    abrir();
    await cartao();
    expect(screen.getByRole("link", { name: "Pedir apoio técnico" }).className).toBe(buttonVariants());
    expect(screen.getByRole("link", { name: "WhatsApp de suporte" }).className).toBe(buttonVariants({ variant: "outline" }));
  });
});

describe("escolher um plano", () => {
  it("quem já assina troca na mesma assinatura, sem ir ao checkout", async () => {
    client.getPlanChange.mockResolvedValue(estado());
    const user = userEvent.setup();
    abrir();
    const botoes = await screen.findAllByRole("button", { name: "Trocar para este plano" });
    expect(botoes).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Seu plano atual" })).toBeDisabled();
    await user.click(botoes.at(-1)!);
    expect(within(await screen.findByRole("dialog")).getByText(/De .*mensal, para Performance, cobrança mensal/u)).toBeInTheDocument();
    expect(endereco()).toBe("/planos");
  });

  it("assinatura que não pode trocar agora: diz por quê e não vai ao checkout", async () => {
    client.getPlanChange.mockResolvedValue(estado({ changeable: false, reason: "BILLING_PLAN_CHANGE_ENDING", message: "Esta assinatura está marcada para terminar." }));
    const user = userEvent.setup();
    abrir();
    await user.click((await screen.findAllByRole("button", { name: "Trocar para este plano" }))[0]!);
    expect(await screen.findByText("Esta assinatura está marcada para terminar.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(endereco()).toBe("/planos");
  });

  it("sem assinatura na Stripe: segue para a contratação", async () => {
    client.getPlanChange.mockResolvedValue(estado({ changeable: false, reason: "BILLING_PLAN_CHANGE_NO_SUBSCRIPTION", message: "Contrate um plano.", current: null, subscribe: "any" }));
    const user = userEvent.setup();
    abrir();
    await waitFor(() => expect(client.getPlanChange).toHaveBeenCalled());
    await user.click(await screen.findByRole("button", { name: "Assinar Performance" }));
    await waitFor(() => expect(endereco()).toBe("/checkout?plan=enterprise&cycle=monthly"));
  });

  it("término marcado ou contestação em aberto: a tela mostra o aviso sem precisar clicar", async () => {
    client.getPlanChange.mockResolvedValue(estado({ endsAt: "2027-01-16T12:00:00.000Z", notices: ["Sua assinatura termina em 16/01/2027. Até lá o acesso continua, e nada mais será cobrado."] }));
    abrir();
    expect(await screen.findByRole("region", { name: "Sobre a sua assinatura" })).toHaveTextContent("Sua assinatura termina em 16/01/2027.");
  });

  it("plano longo: mostra quando renova e por quanto, e só para de renovar depois da confirmação", async () => {
    client.getPlanChange.mockResolvedValue(estado({ renewal: { planCode: "starter", interval: "yearly", subscriptionId: "assinatura-1", at: "2027-11-16T12:00:00.000Z", amountCents: 125_880 } }));
    client.stopRenewal.mockResolvedValue(undefined);
    const user = userEvent.setup();
    abrir();
    const aviso = await screen.findByRole("region", { name: "Renovação do seu plano" });
    expect(aviso.textContent!.replace(/\s/gu, " ")).toMatch(/renova em 16\/11\/2027, por R\$ 1\.258,80\./u);
    await user.click(within(aviso).getByRole("button", { name: "Não renovar" }));
    const pergunta = await screen.findByRole("alertdialog", { name: "Não renovar o plano?" });
    expect(pergunta).toHaveTextContent("O acesso continua até 16/11/2027");
    await user.click(within(pergunta).getByRole("button", { name: "Continuar renovando" }));
    expect(client.stopRenewal).not.toHaveBeenCalled();
    await user.click(within(aviso).getByRole("button", { name: "Não renovar" }));
    client.getPlanChange.mockResolvedValue(estado({ endsAt: "2027-11-16T12:00:00.000Z" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Não renovar" }));
    await waitFor(() => expect(client.stopRenewal).toHaveBeenCalledExactlyOnceWith({ tenantId: "t-1", companyId: "c-1", subscriptionId: "assinatura-1" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Renovação do seu plano" })).toBeNull());
  });

  it("sem renovação de plano longo, não há esse aviso", async () => {
    client.getPlanChange.mockResolvedValue(estado({ notices: ["Aviso."] }));
    abrir();
    await screen.findByRole("region", { name: "Sobre a sua assinatura" });
    expect(screen.queryByRole("region", { name: "Renovação do seu plano" })).toBeNull();
  });

  it("assinatura que terminou com tempo pago: diz até quando vale e não abre outra contratação", async () => {
    const message = "Sua assinatura terminou e não cobra mais. O que você já pagou continua valendo; quando acabar, contrate um plano de novo.";
    client.getPlanChange.mockResolvedValue(estado({ changeable: false, reason: "BILLING_PLAN_CHANGE_PAID_TIME_LEFT", message, current: null, endsAt: "2027-01-16T12:00:00.000Z" }));
    const user = userEvent.setup();
    abrir();
    await waitFor(() => expect(client.getPlanChange).toHaveBeenCalled());
    await user.click(await screen.findByRole("button", { name: /Performance/u }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(endereco()).toBe("/planos");
  });

  describe("contestação em aberto, sem acesso", () => {
    const aviso = "Um pagamento seu está em contestação no banco. Até ela terminar, só o plano mensal pode ser contratado. Escolha um plano mensal.";
    const suspensa = () => estado({ changeable: false, reason: "BILLING_PLAN_CHANGE_DISPUTE_OPEN", message: aviso, current: { planCode: "professional", interval: "yearly" }, subscribe: "monthly", notices: [aviso] });

    it.each([[0, "starter"], [1, "professional"], [3, "enterprise"]])("o mensal que o aviso recomenda é contratado ali: cartão %i, %s", async (cartao, plano) => {
      client.getPlanChange.mockResolvedValue(suspensa());
      const user = userEvent.setup();
      abrir();
      expect(await screen.findByRole("region", { name: "Sobre a sua assinatura" })).toHaveTextContent(aviso);
      expect(screen.queryByRole("button", { name: /Seu plano atual|Trocar para este plano|Mudar para este ciclo/u })).toBeNull();
      await user.click(screen.getAllByRole("button", { name: "Contratar este plano" })[cartao]!);
      await waitFor(() => expect(endereco()).toBe(`/checkout?plan=${plano}&cycle=monthly`));
    });

    it.each(["Anual", "Semestral"])("%s: repete o aviso e não abre a contratação", async (ciclo) => {
      client.getPlanChange.mockResolvedValue(suspensa());
      const user = userEvent.setup();
      abrir();
      await screen.findByRole("region", { name: "Sobre a sua assinatura" });
      await user.click(screen.getByRole("button", { name: new RegExp(ciclo, "u") }));
      await user.click(screen.getAllByRole("button", { name: "Contratar este plano" }).at(-1)!);
      expect(await screen.findByRole("alert")).toHaveTextContent(aviso);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(endereco()).toBe("/planos");
    });
  });

  it("pagamento devolvido, sem acesso: qualquer plano e ciclo pode ser contratado", async () => {
    client.getPlanChange.mockResolvedValue(estado({ changeable: false, reason: "BILLING_PLAN_CHANGE_PAYMENT_REVERSED", message: "Contrate um plano de novo.", subscribe: "any", notices: ["Contrate um plano de novo."] }));
    const user = userEvent.setup();
    abrir();
    await screen.findByRole("region", { name: "Sobre a sua assinatura" });
    await user.click(screen.getByRole("button", { name: /Anual/u }));
    await user.click(screen.getAllByRole("button", { name: "Contratar este plano" }).at(-1)!);
    await waitFor(() => expect(endereco()).toBe("/checkout?plan=enterprise&cycle=yearly"));
  });

  it("não deu para conferir a assinatura: avisa e não abre outra contratação", async () => {
    client.getPlanChange.mockRejectedValue(new Error("fora do ar"));
    const user = userEvent.setup();
    abrir();
    await user.click(await screen.findByRole("button", { name: "Assinar Performance" }));
    expect(await screen.findByText(/Não foi possível conferir a sua assinatura agora/u)).toBeInTheDocument();
    expect(endereco()).toBe("/planos");
  });
});

it("quem não cuida da assinatura vê os planos, sem avisos nem portal", async () => {
  const dona = pessoa.atual;
  pessoa.atual = doServidor("company_member", ["company:read"]);
  try {
    abrir();
    expect(await screen.findByText(/só para quem administra a assinatura/u)).toBeInTheDocument();
    expect(client.getPlanChange).not.toHaveBeenCalled();
  } finally { pessoa.atual = dona; }
});

describe("conferir o pagamento da contratação", () => {
  it.each([
    ["paid", /Assinatura em dia/u],
    ["pending", /ainda não foi concluído/u],
    ["expired", /O link de pagamento venceu. Escolha o plano de novo/u],
    ["not_found", /A Stripe não tem pagamento esperando liberação/u],
  ])("%s: diz o que a Stripe respondeu", async (paymentStatus, mensagem) => {
    client.getPlanChange.mockResolvedValue(estado({ changeable: false, current: null, subscribe: "any" }));
    reconcilePayment.mockResolvedValue({ reconciled: false, paymentStatus });
    const user = userEvent.setup();
    abrir();
    await user.click(await screen.findByRole("button", { name: "Conferir pagamento" }));
    expect(await screen.findByText(mensagem)).toBeInTheDocument();
  });
});
