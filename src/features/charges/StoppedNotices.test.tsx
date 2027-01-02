import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { financeKeys } from "@/features/finance/keys";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { StoppedNotices } from "./StoppedNotices";
import { CH_PAGA, chargesRoutes, makeRefundNotice, makeStoppedNotice, newFake, type FakeCharges } from "./test-fixtures";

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
const RETRY = `/api/finance/payment-notices/${CH_PAGA}/retry`;
let server: FakeCharges;

function setup(partial: Parameters<typeof newFake>[0] = { stoppedNotices: [makeStoppedNotice()] }) {
  server = newFake(partial);
  routeApi(mocked, chargesRoutes(server));
  return renderWithClient(<StoppedNotices />);
}

beforeEach(() => {
  accessState.options = {};
  setViewport(360);
  for (const fn of [...Object.values(mocked), ...Object.values(toasts)]) fn.mockReset();
});

describe("Pagamentos avisados sem baixa (REQ-F3-020/022)", () => {
  it("mostra valor, cliente, dia do aviso e o motivo; tentar de novo confirma e atualiza o Financeiro", async () => {
    const { client, container } = setup();
    client.setQueryData(financeKeys.titles("empresa-a"), { items: [] });
    const item = await screen.findByRole("article", { name: /R\$\s*250,00 · Padaria Sol Ltda/u });
    expect(item).toHaveTextContent("Avisado em 08/12/2026. O provedor não respondeu.");
    expect(item).toHaveTextContent("Parado: o DZ23 não tenta mais sozinho.");
    await expectNoAxeViolations(container);
    await userEvent.setup().click(within(item).getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Pagamento confirmado pelo provedor."));
    await waitFor(() => expect(screen.queryByRole("article")).toBeNull());
    expect(server.calls.filter((call) => call.method === "POST")).toEqual([{ method: "POST", path: RETRY, body: {} }]);
    expect(client.getQueryState(financeKeys.titles("empresa-a"))?.isInvalidated).toBe(true);
  });

  it("sem confirmação diz o motivo e deixa tentar de novo; erro do servidor aparece", async () => {
    const user = userEvent.setup();
    setup();
    server.overrides.set(`POST ${RETRY}`, () => ok({ state: "parado", reason: "sem_conta" }));
    const button = await screen.findByRole("button", { name: "Tentar de novo" });
    await user.click(button);
    await waitFor(() => expect(toasts.warning).toHaveBeenCalledWith(expect.stringContaining("Cadastre uma em Financeiro")));
    server.overrides.set(`POST ${RETRY}`, () => { throw apiError(404, "PAYMENT_NOTICE_NOT_FOUND", "Aviso de pagamento não encontrado nesta empresa. Atualize a lista."); });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Aviso de pagamento não encontrado nesta empresa. Atualize a lista."));
  });

  it("estorno avisado sem registro: quadro próprio, com valor, cliente e motivo; tentar de novo registra e tira da lista; parcial sem valor diz isso", async () => {
    const user = userEvent.setup();
    const partial = makeRefundNotice({ id: "99999999-0000-4000-8000-000000000002", reason: "sem_valor", amountCents: null });
    const { container } = setup({ refundNotices: [makeRefundNotice(), partial] });
    const board = await screen.findByRole("region", { name: "Estornos avisados sem registro" });
    expect(screen.queryByRole("region", { name: "Pagamentos avisados sem baixa" })).toBeNull();
    const item = within(board).getByRole("article", { name: /^R\$\s*75,00 · Padaria Sol Ltda/u });
    expect(item).toHaveTextContent("Avisado em 08/12/2026. O DZ23 não conseguiu registrar o estorno.");
    expect(within(board).getByRole("article", { name: /^Parte de R\$\s*250,00/u })).toHaveTextContent("ainda não disse quanto");
    await expectNoAxeViolations(container);
    await user.click(within(item).getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Estorno registrado. Veja em Pagamentos sem título."));
    await waitFor(() => expect(within(board).getAllByRole("article")).toHaveLength(1));
    server.overrides.set(`POST /api/finance/refund-notices/${partial.id}/retry`, () => ok({ state: "pendente", reason: "sem_valor" }));
    await user.click(within(board).getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(toasts.warning).toHaveBeenCalledWith(expect.stringContaining("Ainda sem registro.")));
  });

  it("estorno em processamento explica a espera; passados 7 dias, quem conferiu no provedor encerra, depois de confirmar", async () => {
    const user = userEvent.setup();
    const late = makeRefundNotice({ id: "99999999-0000-4000-8000-000000000003", reason: "sem_valor", amountCents: null, overdue: true });
    const { container } = setup({ refundNotices: [makeRefundNotice({ reason: "em_processamento", amountCents: null, payerName: "Oficina Lua Ltda" }), late] });
    const board = await screen.findByRole("region", { name: "Estornos avisados sem registro" });
    const waiting = within(board).getByRole("article", { name: /Oficina Lua/u });
    expect(waiting).toHaveTextContent("O provedor ainda está processando este estorno.");
    expect(within(waiting).queryByRole("button", { name: "Já conferi, encerrar" })).toBeNull();
    await expectNoAxeViolations(container);
    await user.click(within(board).getByRole("button", { name: "Já conferi, encerrar" }));
    await user.click(await screen.findByRole("button", { name: "Voltar" }));
    expect(server.calls.filter((call) => call.method === "POST")).toEqual([]);
    await user.click(within(board).getByRole("button", { name: "Já conferi, encerrar" }));
    await user.click(await screen.findByRole("button", { name: "Encerrar aviso" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Aviso de estorno encerrado."));
    expect(server.calls.filter((call) => call.method === "POST")).toMatchObject([{ path: `/api/finance/refund-notices/${late.id}/retry`, body: { checked: true } }]);
  });

  it("estorno maior que o pago: explica, deixa encerrar sem esperar o prazo e diz até onde registra", async () => {
    const user = userEvent.setup();
    const { container } = setup({ refundNotices: [makeRefundNotice({ reason: "valor_maior_que_o_pago", amountCents: 9_900_000 })] });
    const item = await screen.findByRole("article", { name: /^R\$\s*99\.000,00 · Padaria Sol Ltda/u });
    expect(item).toHaveTextContent("maior do que o cliente pagou. Nada foi registrado.");
    expect(item).toHaveTextContent("registra só até o valor pago");
    await expectNoAxeViolations(container);
    await user.click(within(item).getByRole("button", { name: "Já conferi, encerrar" }));
    expect(await screen.findByRole("alertdialog", { name: "O pagamento foi todo devolvido?" })).toHaveTextContent("registra o estorno até o valor pago");
    await user.click(screen.getByRole("button", { name: "Encerrar aviso" }));
    await waitFor(() => expect(server.calls.filter((call) => call.method === "POST")).toMatchObject([{ body: { checked: true } }]));
  });

  it("sem nada parado não aparece; falha de leitura é dita; quem não aprova recebimentos não pede nada", async () => {
    const empty = setup({});
    await waitFor(() => expect(server.calls).toHaveLength(1));
    expect(empty.container).toBeEmptyDOMElement();
    empty.unmount();
    const failing = setup({ overrides: new Map([["GET /api/finance/payment-notices/stopped", () => { throw apiError(500, "INTERNAL_ERROR", "Falha."); }]]) });
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível ver se há pagamento avisado sem baixa ou estorno sem registro.");
    failing.unmount();
    accessState.options = { denyActions: [["finance_receivables", "approve"]] };
    const denied = setup();
    expect(denied.container).toBeEmptyDOMElement();
    expect(server.calls).toHaveLength(0);
  });
});
