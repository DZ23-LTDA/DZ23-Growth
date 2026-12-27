import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import type { ChargeSending } from "@/features/charges/api";
import { sendingNote, sendingRefetchMs } from "@/features/charges/format";
import { CHARGE_ATIVA, CHARGE_CRIANDO, CH_ATIVA, PARC_B, chargesRoutes, makeCharge, newFake, type FakeCharges } from "@/features/charges/test-fixtures";
import { ChargesPage } from "@/pages/ChargesPage";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));
const people = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/services/team.service", () => ({ TeamApiClient: people }));

const mocked = apiMock(api);
let server: FakeCharges;

const sending = (action: ChargeSending["action"], state: ChargeSending["state"]): ChargeSending =>
  ({ action, state, code: null, since: "2026-12-09T13:00:00.000Z", responsibleId: "usuario-1" });

const NAO_GEROU = makeCharge({
  id: "c2000000-0000-4000-8000-000000000001", installmentId: PARC_B, status: "falhou", description: "Mensalidade SINTETICO", payer: { name: "Cliente SINTETICO Um", documentKind: "cnpj" },
  failureMessage: "Endereço incompleto.", pixCopiaECola: null, linhaDigitavel: null, sending: sending("gerar", "nao_saiu"), needsAction: true,
});
const NAO_CANCELOU = makeCharge({
  id: "c2000000-0000-4000-8000-000000000002", description: "Aluguel SINTETICO", payer: { name: "Cliente SINTETICO Dois", documentKind: "cnpj" }, sending: sending("cancelar", "incerto"), needsAction: true,
});
const CANCELANDO = makeCharge({ sending: sending("cancelar", "enviando"), needsAction: false });

function setup(charges = [CHARGE_ATIVA]) {
  server = newFake({ charges });
  routeApi(mocked, chargesRoutes(server));
  const tenant = { tenant: { company: { id: "empresa-a" } } } as never;
  return renderWithClient(<TenantContext.Provider value={tenant}><ChargesPage /></TenantContext.Provider>, "/dashboard/cobrancas");
}

async function openDetail(name: RegExp) {
  await userEvent.setup().click(await screen.findByRole("button", { name }));
  return screen.findByRole("dialog", { name: /Cobrança/u });
}

/** Abre pela aba "Não saíram". */
async function openDetailIn(client: RegExp) {
  await userEvent.setup().click(await screen.findByRole("tab", { name: "Não saíram (1)" }));
  return openDetail(new RegExp(`Ver cobrança de ${client.source}`, "u"));
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
  people.list.mockReset().mockResolvedValue([{ id: "usuario-1", name: "Pessoa SINTETICA" }]);
  setViewport(1280);
});

describe("Cobranças: enviando, enviado, não saiu (F7-FILA-EXTERNA)", () => {
  it("cancelamento a caminho: a lista diz 'Enviando' e o detalhe não deixa pedir de novo", async () => {
    setup([CANCELANDO]);
    const row = await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    expect(within(row).getByText("Enviando")).toBeInTheDocument();
    const dialog = await openDetail(/Ver cobrança de Padaria/u);
    expect(within(dialog).getByText(/pedido de cancelamento está sendo enviado/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cancelar cobrança" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Mudar o vencimento" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Atualizar situação" })).toBeEnabled();
  });

  it("pedido sem resposta em conferência: a lista e o detalhe dizem a hora da próxima, e que não precisa gerar outra", async () => {
    const at = new Date(Date.now() + 6 * 60_000);
    const time = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" }).format(at);
    setup([{ ...CHARGE_CRIANDO, sending: { ...sending("gerar", "enviando"), code: "CHARGE_AWAITING_CHECK", nextCheckAt: at.toISOString() } }]);
    const note = new RegExp(`O banco não respondeu a este pedido\\. Vamos conferir de novo (?:às|em \\d{2}/\\d{2}/\\d{4}) ${time}.*Não precisa gerar outra`, "u");
    expect(await screen.findByText(note)).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /Não saíram/u })).not.toBeInTheDocument();
    const dialog = await openDetail(/Ver cobrança de/u);
    expect(within(dialog).getByText(note)).toBeInTheDocument();
    expect(within(dialog).queryByText(/Atualize em alguns minutos/u)).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Atualizar situação" })).toBeEnabled();
    expect(within(dialog).queryByRole("button", { name: "Gerar de novo" })).not.toBeInTheDocument();
    await expectNoAxeViolations(dialog);
  });

  it("pedido que acabou de entrar na fila: a lista e o detalhe dizem que está sendo enviado, e não que o banco deixou de responder", async () => {
    setup([{ ...CHARGE_CRIANDO, sending: sending("gerar", "enviando") }]);
    const note = "A cobrança está sendo enviada ao banco. Não precisa gerar outra.";
    expect(await screen.findByText(note)).toBeInTheDocument();
    const dialog = await openDetail(/Ver cobrança de/u);
    expect(within(dialog).getByText(note)).toBeInTheDocument();
    expect(screen.queryByText(/O banco não respondeu/u)).not.toBeInTheDocument();
  });

  it("a hora já passou, ou o que espera é o cancelamento: a frase continua certa", () => {
    const waiting = (action: ChargeSending["action"], nextCheckAt: string) => sendingNote({ status: "ativa", sending: { ...sending(action, "enviando"), code: "PAYMENT_PROVIDER_TIMEOUT", nextCheckAt } }, null);
    expect(waiting("gerar", "2026-01-01T12:00:00.000Z")).toMatch(/^O banco não respondeu a este pedido\. Vamos conferir de novo em instantes: /u);
    expect(waiting("cancelar", "2026-01-01T12:00:00.000Z")).toBe("O banco não respondeu ao cancelamento. Vamos tentar de novo em instantes. Até a confirmação, o cliente ainda consegue pagar.");
    expect(waiting("reemitir", "2099-01-01T15:30:00.000Z")).toMatch(/Vamos tentar de novo em 01\/01\/2099.12:30.* A cobrança atual vale até a confirmação\.$/u);
  });

  it("o que não saiu vira pendência numa aba própria, com a conta e quem pediu", async () => {
    setup([CHARGE_ATIVA, NAO_GEROU, NAO_CANCELOU]);
    await userEvent.setup().click(await screen.findByRole("tab", { name: "Não saíram (2)" }));
    const failed = await screen.findByRole("row", { name: /Cliente SINTETICO Um/u });
    expect(within(failed).getByText("Não saiu")).toBeInTheDocument();
    expect(await within(failed).findByText("Responsável: Pessoa SINTETICA")).toBeInTheDocument();
    expect(within(screen.getByRole("row", { name: /Cliente SINTETICO Dois/u })).getByText("Sem confirmação")).toBeInTheDocument();
    expect(screen.queryByRole("row", { name: /Padaria Sol Ltda/u })).not.toBeInTheDocument();
  });

  it("sem pendência não há aba nem pergunta de nomes ao servidor", async () => {
    setup([CHARGE_ATIVA, CHARGE_CRIANDO]);
    await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    expect(screen.queryByRole("tab", { name: /Não saíram/u })).not.toBeInTheDocument();
    expect(people.list).not.toHaveBeenCalled();
  });

  it("a que não foi gerada mostra o motivo e 'Gerar de novo' já com a parcela", async () => {
    setup([NAO_GEROU]);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "Não saíram (1)" }));
    const dialog = await openDetail(/Ver cobrança de Cliente SINTETICO Um/u);
    expect(within(dialog).getByText(/Endereço incompleto/u)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Gerar de novo" }));
    const create = await screen.findByRole("dialog", { name: "Cobrar" });
    await user.click(within(create).getByRole("button", { name: /Gerar/u }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "POST" && call.path === `/api/finance/installments/${PARC_B}/charges`)).toBe(true));
  });

  it("quem não pode criar cobrança vê a pendência, sem o botão", async () => {
    accessState.options = { denyActions: [["charges", "create"]] };
    setup([NAO_GEROU]);
    await userEvent.setup().click(await screen.findByRole("tab", { name: "Não saíram (1)" }));
    const dialog = await openDetail(/Ver cobrança de Cliente SINTETICO Um/u);
    expect(within(dialog).queryByRole("button", { name: "Gerar de novo" })).not.toBeInTheDocument();
  });

  it("o que foi enviado aparece no detalhe com a hora", async () => {
    setup([makeCharge({ sending: sending("gerar", "enviado"), needsAction: false })]);
    const dialog = await openDetail(/Ver cobrança de Padaria/u);
    expect(within(dialog).getByText("Envio ao banco")).toBeInTheDocument();
    expect(within(dialog).getByText(/^Enviado em 09\/12\/2026/u)).toBeInTheDocument();
  });

  it("cancelar que ficou na fila não é anunciado como cancelado", async () => {
    setup();
    server.overrides.set(`POST /api/finance/charges/${CH_ATIVA}/cancel`, () => ok({ charge: CANCELANDO }));
    const user = userEvent.setup();
    const dialog = await openDetail(/Ver cobrança de Padaria/u);
    await user.click(within(dialog).getByRole("button", { name: "Cancelar cobrança" }));
    const confirm = await screen.findByRole("alertdialog");
    await user.type(within(confirm).getByLabelText("Motivo"), "Cliente desistiu");
    await user.click(within(confirm).getByRole("button", { name: "Cancelar cobrança" }));
    await waitFor(() => expect(toasts.info).toHaveBeenCalledWith(expect.stringMatching(/está sendo enviado/u)));
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("cancelamento sem resposta do banco: a lista é lida de novo e mostra o que está acontecendo", async () => {
    setup();
    server.overrides.set(`POST /api/finance/charges/${CH_ATIVA}/cancel`, () => {
      server.charges = [CANCELANDO];
      throw apiError(503, "PAYMENT_PROVIDER_UNAVAILABLE", "O banco não respondeu.");
    });
    const user = userEvent.setup();
    const dialog = await openDetail(/Ver cobrança de Padaria/u);
    await user.click(within(dialog).getByRole("button", { name: "Cancelar cobrança" }));
    const confirm = await screen.findByRole("alertdialog");
    await user.type(within(confirm).getByLabelText("Motivo"), "Cliente desistiu");
    await user.click(within(confirm).getByRole("button", { name: "Cancelar cobrança" }));
    expect((await screen.findAllByText(/pedido de cancelamento está sendo enviado/u)).length).toBeGreaterThan(0);
  });

  it("gerar sem confirmação: não oferece gerar outra; confere no banco e só depois libera", async () => {
    const doubtful = { ...NAO_GEROU, sending: sending("gerar", "incerto") };
    setup([doubtful]);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "Não saíram (1)" }));
    const dialog = await openDetail(/Ver cobrança de Cliente SINTETICO Um/u);
    expect(within(dialog).queryByRole("button", { name: "Gerar de novo" })).not.toBeInTheDocument();
    server.refreshTo.set(doubtful.id, { sending: sending("gerar", "nao_saiu") });
    await user.click(within(dialog).getByRole("button", { name: "Conferir no banco" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith(expect.stringMatching(/Conferido no banco/u)));
    expect(await within(dialog).findByRole("button", { name: "Gerar de novo" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Conferir no banco" })).not.toBeInTheDocument();
  });

  it("a cobrança em dúvida já foi paga: diz onde resolver e não oferece gerar outra", async () => {
    const paid = { ...NAO_GEROU, outcomeUncertain: true, sending: { ...sending("gerar", "incerto"), code: "CHARGE_PAID_IN_REVIEW" } };
    setup([{ ...NAO_GEROU, outcomeUncertain: true, sending: sending("gerar", "incerto") }]);
    const dialog = await openDetailIn(/Cliente SINTETICO Um/u);
    server.refreshTo.set(NAO_GEROU.id, paid);
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Conferir no banco" }));
    await waitFor(() => expect(toasts.info).toHaveBeenCalledWith(expect.stringMatching(/já pagou.*Pagamentos sem título/u)));
    expect((await within(dialog).findAllByText(/O cliente já pagou/u)).length).toBeGreaterThan(0);
    expect(within(dialog).queryByRole("button", { name: "Gerar de novo" })).not.toBeInTheDocument();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("a cobrança está no banco com outro valor: mostra os dois valores e manda conferir", async () => {
    setup([{ ...NAO_GEROU, outcomeUncertain: true, failureCode: "CHARGE_AMOUNT_MISMATCH", sending: { ...sending("gerar", "incerto"), code: "CHARGE_AMOUNT_MISMATCH" },
      failureMessage: "Achamos esta cobrança com outro valor: no banco ela está com R$ 999,00, e aqui com R$ 400,00." }]);
    const dialog = await openDetailIn(/Cliente SINTETICO Um/u);
    expect(within(dialog).getByText(/^Achamos esta cobrança.*R\$ 999,00.*R\$ 400,00/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Conferir no banco" })).toBeEnabled();
    expect(within(dialog).queryByRole("button", { name: "Gerar de novo" })).not.toBeInTheDocument();
  });

  it("ainda sem saber se foi criada: mostra a mensagem do servidor, com a hora de conferir de novo", async () => {
    setup([{ ...NAO_GEROU, outcomeUncertain: true, sending: sending("gerar", "incerto") }]);
    server.overrides.set(`POST /api/finance/charges/${NAO_GEROU.id}/refresh`, () => {
      throw apiError(503, "CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED", "Ainda não sabemos se a cobrança foi criada. Confira de novo em 2 minutos.");
    });
    const dialog = await openDetailIn(/Cliente SINTETICO Um/u);
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Conferir no banco" }));
    await waitFor(() => expect(JSON.stringify(toasts.error.mock.calls)).toContain("Confira de novo em 2 minutos."));
  });

  it("quem não pode criar cobrança não confere no banco (a conferência cancela o que achar)", async () => {
    accessState.options = { denyActions: [["charges", "create"]] };
    setup([{ ...NAO_GEROU, sending: sending("gerar", "incerto") }]);
    const dialog = await openDetailIn(/Cliente SINTETICO Um/u);
    expect(within(dialog).queryByRole("button", { name: "Conferir no banco" })).not.toBeInTheDocument();
  });

  it("o valor mudou antes do envio: diz isso e oferece gerar de novo", async () => {
    setup([{ ...NAO_GEROU, sending: { ...sending("gerar", "nao_saiu"), code: "INSTALLMENT_CHANGED" } }]);
    const dialog = await openDetailIn(/Cliente SINTETICO Um/u);
    expect(within(dialog).getByText(/valor ou o vencimento da parcela mudou/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Gerar de novo" })).toBeInTheDocument();
  });

  it("parcela paga antes do envio: quem pediu é avisado por alguns dias, sem nada a refazer", async () => {
    const paid = { ...NAO_GEROU, needsAction: false, sending: { ...sending("gerar", "nao_saiu"), code: "INSTALLMENT_NOT_CHARGEABLE", since: new Date().toISOString() } };
    const { unmount } = setup([paid]);
    const dialog = await openDetailIn(/Cliente SINTETICO Um/u);
    expect(within(dialog).getByText(/foi paga, cancelada ou renegociada antes do envio/u)).toBeInTheDocument();
    expect(await within(dialog).findByText("Responsável: Pessoa SINTETICA")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Gerar de novo" })).not.toBeInTheDocument();
    unmount();
    setup([CHARGE_ATIVA, { ...paid, sending: { ...paid.sending, since: "2026-01-05T12:00:00.000Z" } }]);
    await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    expect(screen.queryByRole("tab", { name: /Não saíram/u })).not.toBeInTheDocument();
  });

  it("pedido de gerar parado há dias: atualizar a situação é o caminho, não gerar outra", async () => {
    setup([{ ...NAO_GEROU, status: "criando", sending: { ...sending("gerar", "incerto"), code: "OUTSIDE_SEND_EXPIRED" } }]);
    const dialog = await openDetailIn(/Cliente SINTETICO Um/u);
    expect(within(dialog).getByText(/ficou dias sem sair/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Atualizar situação" })).toBeEnabled();
    expect(within(dialog).queryByRole("button", { name: "Gerar de novo" })).not.toBeInTheDocument();
  });

  it("segunda cobrança no banco: aparece na aba do que falta resolver, com o que fazer, e sem oferecer gerar outra", async () => {
    const extra = { chargeId: NAO_GEROU.id, providerChargeId: "pay_sobra", state: "viva" as const, code: null, since: "2026-12-09T13:00:00.000Z" };
    const { container } = setup([CHARGE_ATIVA, { ...NAO_GEROU, sending: null, leftovers: [extra] }]);
    await userEvent.setup().click(await screen.findByRole("tab", { name: "Não saíram (1)" }));
    expect(within(await screen.findByRole("row", { name: /Cliente SINTETICO Um/u })).getByText(/Ficou no banco uma segunda cobrança desta parcela/u)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    const dialog = await openDetail(/Ver cobrança de Cliente SINTETICO Um/u);
    expect(within(dialog).getByRole("button", { name: "Cancelar a que sobrou" })).toBeEnabled();
    expect(within(dialog).queryByRole("button", { name: "Gerar de novo" })).not.toBeInTheDocument();
    expect(sendingRefetchMs([{ ...CHARGE_ATIVA, leftovers: [extra] }])).toBe(false);
    expect(sendingRefetchMs([{ ...CHARGE_ATIVA, leftovers: [{ ...extra, state: "cancelando" }] }])).toBe(30_000);
  });

  it("a tela se atualiza sozinha só enquanto há algo a caminho", () => {
    expect(sendingRefetchMs([CHARGE_ATIVA, NAO_GEROU])).toBe(false);
    expect(sendingRefetchMs(undefined)).toBe(false);
    expect(sendingRefetchMs([CHARGE_ATIVA, CANCELANDO])).toBe(30_000);
  });

  it("sem violação de acessibilidade, em lista e em cartões", async () => {
    const { container, unmount } = setup([NAO_GEROU, CANCELANDO]);
    await screen.findByRole("tab", { name: "Não saíram (1)" });
    await expectNoAxeViolations(container);
    unmount();
    setViewport(390);
    const mobile = setup([NAO_GEROU, CANCELANDO]);
    expect(await screen.findByText("Enviando")).toBeInTheDocument();
    await expectNoAxeViolations(mobile.container);
  });
});
