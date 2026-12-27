import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi } from "@/test/parties";

import { ChargeDetail } from "./ChargeDetail";
import { CHARGE_ATIVA, CHARGE_CANCELADA, CHARGE_CRIANDO, CHARGE_ENCERRADA, CHARGE_PAGA, CH_ATIVA, LINHA, PARC_A, PIX, chargesRoutes, makeCharge, newFake, type FakeCharges } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const mocked = apiMock(api);
let server: FakeCharges;

function renderDetail(charge = CHARGE_ATIVA, partial: Parameters<typeof newFake>[0] = {}) {
  server = newFake({ charges: [charge], ...partial });
  routeApi(mocked, chargesRoutes(server));
  const onClose = vi.fn();
  return { ...renderWithClient(<ChargeDetail charge={charge} onClose={onClose} />), onClose };
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Detalhe da cobrança (F3-I4)", () => {
  it("mostra valor, vencimento, pagador (só o nome) e os meios de pagar com 'Copiar'", async () => {
    renderDetail();
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    expect(within(dialog).getByText("Padaria Sol Ltda")).toBeInTheDocument();
    expect(within(dialog).getByText(/R\$\s*400,00/u)).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Linha digitável")).toHaveValue(LINHA);
    expect(within(dialog).getByLabelText("Pix copia e cola")).toHaveValue(PIX);
    expect(dialog.textContent).not.toMatch(/CNPJ|CPF/u);
  });

  it("linha do tempo: gerada, enviada (da régua), paga e baixada", async () => {
    renderDetail(CHARGE_PAGA, {
      dunning: { paused: false, status: "paga", messages: [
        { id: "m1", installmentId: PARC_A, channel: "email", status: "enviada", scheduledFor: "2026-12-04T11:00:00.000Z", sentAt: "2026-12-04T11:00:05.000Z", skipReason: null, offsetDays: -1 },
      ] },
    });
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    const timeline = await within(dialog).findByRole("list", { name: "Linha do tempo" });
    await waitFor(() => expect(within(timeline).getByText("Enviada")).toBeInTheDocument());
    const labels = within(timeline).getAllByRole("listitem").map((item) => item.textContent);
    expect(labels[0]).toMatch(/Gerada.*05\/12\/2026/u);
    expect(labels.some((text) => /Enviada.*04\/12\/2026/u.test(text ?? ""))).toBe(true);
    expect(labels.some((text) => /Paga.*07\/12\/2026/u.test(text ?? ""))).toBe(true);
    expect(labels.some((text) => /Baixada na parcela/u.test(text ?? ""))).toBe(true);
  });

  it("cobrança ainda não enviada diz 'Ainda não enviada'", async () => {
    renderDetail();
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    expect(await within(dialog).findByText("Ainda não enviada")).toBeInTheDocument();
  });

  it("cobrança paga mostra bruto, tarifa do provedor e líquido quando o servidor informa a tarifa", async () => {
    renderDetail(makeCharge({ ...CHARGE_PAGA, providerFeeCents: 199, netCents: 24_801 }));
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    const money = within(dialog).getByRole("group", { name: "Valores recebidos" });
    expect(within(money).getByText("Valor pago")).toBeInTheDocument();
    expect(within(money).getByText(/R\$\s*250,00/u)).toBeInTheDocument();
    expect(within(money).getByText("Tarifa do provedor")).toBeInTheDocument();
    expect(within(money).getByText(/R\$\s*1,99/u)).toBeInTheDocument();
    expect(within(money).getByText("Líquido na conta")).toBeInTheDocument();
    expect(within(money).getByText(/R\$\s*248,01/u)).toBeInTheDocument();
  });

  it("FIX-TELAS3: tarifa devolvida (0) aparece como R$ 0,00 e o líquido igual ao pago", async () => {
    renderDetail(makeCharge({ ...CHARGE_PAGA, providerFeeCents: 0, netCents: 25_000 }));
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    const money = within(dialog).getByRole("group", { name: "Valores recebidos" });
    expect(within(money).getByText("Tarifa do provedor")).toBeInTheDocument();
    expect(within(money).getByText(/^R\$\s*0,00$/u)).toBeInTheDocument();
    expect(within(money).getByText("Líquido na conta")).toBeInTheDocument();
    expect(within(money).getAllByText(/R\$\s*250,00/u)).toHaveLength(2);
    expect(within(dialog).queryByText(/despesa automática/u)).not.toBeInTheDocument();
  });

  it("FIX-TELAS3: com tarifa informada o líquido vem do servidor (netCents), não de uma conta da tela", async () => {
    renderDetail(makeCharge({ ...CHARGE_PAGA, providerFeeCents: 199, netCents: 24_000 }));
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    const money = within(dialog).getByRole("group", { name: "Valores recebidos" });
    expect(within(money).getByText(/R\$\s*240,00/u)).toBeInTheDocument();
  });

  it("FIX-TELAS3: 'Vista pelo cliente' entra na linha do tempo com a data (viewedAt)", async () => {
    renderDetail(makeCharge({ ...CHARGE_ATIVA, viewedAt: "2026-12-06T13:30:00.000Z" }));
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    const timeline = await within(dialog).findByRole("list", { name: "Linha do tempo" });
    const labels = within(timeline).getAllByRole("listitem").map((item) => item.textContent ?? "");
    expect(labels.some((text) => /Vista pelo cliente.*06\/12\/2026/u.test(text))).toBe(true);
  });

  it("FIX-TELAS3: viewedAt nulo não mostra o passo 'Vista pelo cliente'", async () => {
    renderDetail(makeCharge({ ...CHARGE_ATIVA, viewedAt: null }));
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    await within(dialog).findByRole("list", { name: "Linha do tempo" });
    expect(within(dialog).queryByText("Vista pelo cliente")).not.toBeInTheDocument();
  });

  it("paga sem informação de tarifa mostra só o valor pago (não inventa tarifa)", async () => {
    renderDetail(CHARGE_PAGA);
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    const money = within(dialog).getByRole("group", { name: "Valores recebidos" });
    expect(within(money).queryByText("Tarifa do provedor")).not.toBeInTheDocument();
    expect(within(money).queryByText("Líquido na conta")).not.toBeInTheDocument();
  });

  it("paga não oferece cancelar nem pagar de novo (sem meios de pagamento)", async () => {
    renderDetail(CHARGE_PAGA);
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    expect(within(dialog).queryByRole("button", { name: "Cancelar cobrança" })).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Pix copia e cola")).not.toBeInTheDocument();
    expect(within(dialog).getByText(/Pagamento recebido em 07\/12\/2026/u)).toBeInTheDocument();
  });

  it("criando: 'Aguardando confirmação do banco', sem meios de pagar e sem cancelar às cegas", async () => {
    renderDetail(CHARGE_CRIANDO);
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    expect(within(dialog).getByText("Aguardando confirmação do banco")).toBeInTheDocument();
    expect(within(dialog).getByText(/O banco ainda não confirmou/u)).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Pix copia e cola")).not.toBeInTheDocument();
  });

  it("encerrada é informativa: tentativa sem resposta do banco já resolvida, sem aviso de erro", async () => {
    renderDetail(CHARGE_ENCERRADA);
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    expect(within(dialog).getByText(/tentativa sem resposta do banco, já resolvida/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("cancelada mostra o motivo e quando", async () => {
    renderDetail(CHARGE_CANCELADA);
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    expect(within(dialog).getByText(/Cliente desistiu/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Cancelada em 06\/12\/2026/u)).toBeInTheDocument();
  });

  it("cancelar a cobrança exige o motivo (3 letras) e manda o motivo", async () => {
    renderDetail();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    await user.click(within(dialog).getByRole("button", { name: "Cancelar cobrança" }));
    const confirm = await screen.findByRole("alertdialog");
    const button = within(confirm).getByRole("button", { name: "Cancelar cobrança" });
    expect(button).toBeDisabled();
    await user.type(within(confirm).getByLabelText("Motivo"), "Ok");
    expect(button).toBeDisabled();
    await user.type(within(confirm).getByLabelText("Motivo"), "bra");
    await user.click(button);
    await waitFor(() => expect(server.calls.find((call) => call.path === `/api/finance/charges/${CH_ATIVA}/cancel`)?.body).toEqual({ reason: "Okbra" }));
    expect(toasts.success).toHaveBeenCalledWith("Cobrança cancelada.");
  });

  it("segunda cobrança no banco: o aviso explica e o botão cancela só ela, pela cobrança que a trouxe", async () => {
    const extra = { chargeId: CHARGE_ENCERRADA.id, providerChargeId: "pay_sobra", state: "viva" as const, code: null, since: "2026-12-09T12:00:00.000Z" };
    const charge = makeCharge({ leftovers: [extra] });
    renderDetail(charge);
    server.overrides.set(`POST /api/finance/charges/${CHARGE_ENCERRADA.id}/cancel`, () => ({ success: true, data: { charge: { ...CHARGE_ENCERRADA, leftovers: [] } } }));
    const user = userEvent.setup();
    const notice = await screen.findByRole("status", { name: "Segunda cobrança no banco" });
    expect(notice).toHaveTextContent(/o cliente ainda consegue pagar por ela/u);
    await user.click(within(notice).getByRole("button", { name: "Cancelar a que sobrou" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Cancelar a cobrança que sobrou?" });
    expect(confirm).toHaveTextContent(/A cobrança principal, se houver, continua como está/u);
    await user.type(within(confirm).getByLabelText("Motivo"), "Sobrou no banco");
    await user.click(within(confirm).getByRole("button", { name: "Cancelar a que sobrou" }));
    await waitFor(() => expect(server.calls.filter((call) => call.path.endsWith("/cancel"))).toEqual([
      expect.objectContaining({ path: `/api/finance/charges/${CHARGE_ENCERRADA.id}/cancel`, body: { reason: "Sobrou no banco", leftoverId: "pay_sobra" } }),
    ]));
    expect(toasts.success).toHaveBeenCalledWith("A segunda cobrança foi cancelada no banco.");
  });

  it("segunda cobrança ainda na lista depois do pedido: diz que está sendo enviado, não que cancelou", async () => {
    const extra = { chargeId: CH_ATIVA, providerChargeId: "pay_sobra", state: "viva" as const, code: null, since: "2026-12-09T12:00:00.000Z" };
    renderDetail(makeCharge({ leftovers: [extra] }));
    server.overrides.set(`POST /api/finance/charges/${CH_ATIVA}/cancel`, () => ({ success: true, data: { charge: makeCharge({ leftovers: [{ ...extra, state: "cancelando" }] }) } }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Cancelar a que sobrou" }));
    const confirm = await screen.findByRole("alertdialog");
    await user.type(within(confirm).getByLabelText("Motivo"), "Sobrou no banco");
    await user.click(within(confirm).getByRole("button", { name: "Cancelar a que sobrou" }));
    await waitFor(() => expect(toasts.info).toHaveBeenCalledWith(expect.stringMatching(/está sendo enviado ao banco/u)));
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it.each([["paga", /Pagamentos sem título/u], ["cancelando", /está sendo enviado ao banco/u]] as const)("segunda cobrança %s: explica, sem botão de cancelar", async (state, text) => {
    renderDetail(makeCharge({ leftovers: [{ chargeId: CH_ATIVA, providerChargeId: "pay_sobra", state, code: null, since: "2026-12-09T12:00:00.000Z" }] }));
    expect(await screen.findByRole("status", { name: "Segunda cobrança no banco" })).toHaveTextContent(text);
    expect(screen.queryByRole("button", { name: "Cancelar a que sobrou" })).not.toBeInTheDocument();
  });

  it("segunda cobrança: quem não pode cancelar vê o aviso, sem o botão", async () => {
    accessState.options = { denyActions: [["charges", "delete"]] };
    renderDetail(makeCharge({ leftovers: [{ chargeId: CH_ATIVA, providerChargeId: "pay_sobra", state: "viva", code: "PAYMENT_PROVIDER_AUTH", since: "2026-12-09T12:00:00.000Z" }] }));
    expect(await screen.findByRole("status", { name: "Segunda cobrança no banco" })).toHaveTextContent(/O último cancelamento não deu certo/u);
    expect(screen.queryByRole("button", { name: "Cancelar a que sobrou" })).not.toBeInTheDocument();
  });

  it("cancelar pago no meio do caminho (409) mostra a mensagem do servidor", async () => {
    renderDetail();
    server.overrides.set(`POST /api/finance/charges/${CH_ATIVA}/cancel`, () => {
      throw apiError(409, "CHARGE_ALREADY_PAID", "Esta cobrança já foi paga: não dá para cancelar. Para devolver, estorne a baixa no Financeiro.");
    });
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    await user.click(within(dialog).getByRole("button", { name: "Cancelar cobrança" }));
    const confirm = await screen.findByRole("alertdialog");
    await user.type(within(confirm).getByLabelText("Motivo"), "Cliente pediu");
    await user.click(within(confirm).getByRole("button", { name: "Cancelar cobrança" }));
    expect(await within(confirm).findByRole("alert")).toHaveTextContent(/já foi paga/u);
  });

  it("sem charges.delete não há 'Cancelar cobrança'; sem charges.edit não há 'Gerar de novo'", async () => {
    accessState.options = { denyActions: [["charges", "delete"], ["charges", "edit"]] };
    renderDetail();
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    expect(within(dialog).queryByRole("button", { name: "Cancelar cobrança" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Mudar o vencimento" })).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText("Linha digitável")).toBeInTheDocument();
  });

  it("mudar o vencimento reemite a cobrança com a data nova", async () => {
    renderDetail();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    await user.click(within(dialog).getByRole("button", { name: "Mudar o vencimento" }));
    const confirm = await screen.findByRole("alertdialog");
    await user.clear(within(confirm).getByLabelText("Novo vencimento"));
    await user.type(within(confirm).getByLabelText("Novo vencimento"), "2026-12-30");
    await user.click(within(confirm).getByRole("button", { name: "Gerar de novo" }));
    await waitFor(() => expect(server.calls.find((call) => call.path === `/api/finance/charges/${CH_ATIVA}/reissue`)?.body).toMatchObject({ dueDate: "2026-12-30" }));
  });

  it("'Atualizar situação' consulta o banco e mostra o resultado", async () => {
    renderDetail();
    server.refreshTo.set(CH_ATIVA, { status: "expirada" } as never);
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    await user.click(within(dialog).getByRole("button", { name: "Atualizar situação" }));
    await waitFor(() => expect(server.calls.some((call) => call.path === `/api/finance/charges/${CH_ATIVA}/refresh`)).toBe(true));
  });

  it("régua da parcela: lista as mensagens e 'Pausar lembretes' pausa; 'Retomar lembretes' volta", async () => {
    renderDetail(CHARGE_ATIVA, { dunning: { paused: false, status: "aberta", messages: [
      { id: "m1", installmentId: PARC_A, channel: "email", status: "agendada", scheduledFor: "2026-12-14T11:00:00.000Z", sentAt: null, skipReason: null, offsetDays: -1 },
      { id: "m2", installmentId: PARC_A, channel: "whatsapp", status: "pulada", scheduledFor: "2026-12-15T11:00:00.000Z", sentAt: null, skipReason: "sem_contato", offsetDays: 0 },
    ] } });
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    const regua = await within(dialog).findByRole("region", { name: "Lembretes da parcela" });
    expect(within(regua).getByText(/E-mail/u)).toBeInTheDocument();
    expect(within(regua).getByText(/1 dia antes/u)).toBeInTheDocument();
    expect(within(regua).getByText(/No vencimento/u)).toBeInTheDocument();
    expect(within(regua).getByText(/Pulada: sem contato cadastrado/u)).toBeInTheDocument();
    await user.click(within(regua).getByRole("button", { name: "Pausar lembretes" }));
    expect(await within(regua).findByRole("button", { name: "Retomar lembretes" })).toBeInTheDocument();
    expect(server.calls.some((call) => call.path.endsWith("/dunning/pause"))).toBe(true);
    await user.click(within(regua).getByRole("button", { name: "Retomar lembretes" }));
    expect(await within(regua).findByRole("button", { name: "Pausar lembretes" })).toBeInTheDocument();
  });

  it("sem charges.edit a régua é só leitura (sem pausar)", async () => {
    accessState.options = { denyActions: [["charges", "edit"]] };
    renderDetail();
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    await within(dialog).findByRole("region", { name: "Lembretes da parcela" });
    expect(within(dialog).queryByRole("button", { name: "Pausar lembretes" })).not.toBeInTheDocument();
  });

  it("régua sem mensagens: explica e aponta as Configurações", async () => {
    renderDetail();
    const dialog = await screen.findByRole("dialog", { name: /Cobrança/u });
    expect(await within(dialog).findByText(/Nenhum lembrete agendado/u)).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    const { container } = renderDetail();
    await screen.findByRole("dialog", { name: /Cobrança/u });
    await screen.findByText("Ainda não enviada");
    await expectNoAxeViolations(container);
  });
});

