import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";

import { AcceptDivergenceDialog } from "./AcceptDivergenceDialog";
import { CashMovementDialog } from "./CashMovementDialog";
import { OpenShiftDialog } from "./OpenShiftDialog";
import { ReopenDialog } from "./ReopenDialog";
import { HASH_ACEITAR, HASH_REABRIR, SHIFT, TERMINAL, apiError, fakeApi, installPosFake, makeDetail, makeShift, makeTerminal, newPosFake, renderPos, type FakePos } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;

describe("Diálogos do turno: abrir, sangria/suprimento, reabrir e aceitar divergência (F5-D7)", () => {
  beforeEach(() => {
    server = newPosFake({ current: null });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
  });

  it("abrir turno manda o valor inicial em centavos, o terminal e uma chave", async () => {
    const user = userEvent.setup();
    const onOpened = vi.fn();
    const { container } = renderPos(<OpenShiftDialog terminal={makeTerminal()} defaultOperator="Ana Caixa" onOpened={onOpened} />);
    const form = screen.getByRole("form", { name: "Abrir turno" });
    await user.clear(within(form).getByLabelText("Valor inicial em dinheiro"));
    await user.type(within(form).getByLabelText("Valor inicial em dinheiro"), "100,00");
    await expectNoAxeViolations(container);
    await user.click(within(form).getByRole("button", { name: "Abrir turno" }));
    await waitFor(() => expect(onOpened).toHaveBeenCalled());
    const body = server.last("POST", /\/api\/pos\/v2\/shifts$/u)!.arg as Record<string, unknown>;
    expect(body).toMatchObject({ terminalId: TERMINAL, initialAmountCents: 10000, operator: "Ana Caixa" });
    expect(String(body.idempotencyKey).length).toBeGreaterThanOrEqual(16);
  });

  it("G-17: abrir turno com outro já aberto no caixa — o servidor falso recusa como o real (409) e nada muda", async () => {
    const user = userEvent.setup();
    server.current = makeShift();
    const onOpened = vi.fn();
    renderPos(<OpenShiftDialog terminal={makeTerminal()} defaultOperator="Ana Caixa" onOpened={onOpened} />);
    const form = screen.getByRole("form", { name: "Abrir turno" });
    await user.clear(within(form).getByLabelText("Valor inicial em dinheiro"));
    await user.type(within(form).getByLabelText("Valor inicial em dinheiro"), "100,00");
    await user.click(within(form).getByRole("button", { name: "Abrir turno" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("Já existe um turno aberto neste caixa");
    expect(onOpened).not.toHaveBeenCalled();
    expect(server.current?.id).toBe(SHIFT);
  });

  it("sangria com motivo obrigatório; acima do dinheiro do caixa mostra o erro do servidor", async () => {
    const user = userEvent.setup();
    server.current = makeShift();
    server.failures.push({ method: "POST", path: /\/cash-movements$/u, error: apiError(409, "POS_CASH_INSUFFICIENT", "O valor é maior que o dinheiro esperado no caixa. Confira o valor e tente de novo.", { availableCents: 7550 }) });
    renderPos(<CashMovementDialog open onOpenChange={vi.fn()} shift={makeShift()} type="sangria" />);
    const dialog = await screen.findByRole("dialog", { name: "Sangria" });
    await user.type(within(dialog).getByLabelText("Valor"), "500,00");
    const confirm = within(dialog).getByRole("button", { name: "Registrar sangria" });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Motivo"), "Depósito no banco");
    await user.click(confirm);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("O valor é maior que o dinheiro esperado no caixa");
    expect(server.last("POST", /\/cash-movements$/u)!.arg).toMatchObject({ type: "sangria", amountCents: 50000, reason: "Depósito no banco" });
    await expectNoAxeViolations(document.body);
  });

  it("G-14: a mensagem de sucesso some na tentativa seguinte e concorda com o tipo (suprimento registrado)", async () => {
    const user = userEvent.setup();
    server.current = makeShift();
    renderPos(<CashMovementDialog open onOpenChange={vi.fn()} shift={makeShift()} type="suprimento" />);
    const dialog = await screen.findByRole("dialog", { name: "Suprimento" });
    await user.type(within(dialog).getByLabelText("Valor"), "50,00");
    await user.type(within(dialog).getByLabelText("Motivo"), "Troco do dia");
    await user.click(within(dialog).getByRole("button", { name: "Registrar suprimento" }));
    expect(await within(dialog).findByRole("status")).toHaveTextContent("Suprimento de R$ 50,00 registrado.");
    server.failures.push({ method: "POST", path: /\/cash-movements$/u, error: apiError(409, "POS_SHIFT_CLOSING", "O turno está em fechamento: cancele o fechamento para movimentar.") });
    await user.type(within(dialog).getByLabelText("Valor"), "20,00");
    await user.type(within(dialog).getByLabelText("Motivo"), "Mais troco");
    await user.click(within(dialog).getByRole("button", { name: "Registrar suprimento" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("O turno está em fechamento");
    expect(within(dialog).queryByRole("status")).toBeNull();
  });

  it("reabrir: só com motivo de 10 caracteres e o hash da prévia de reabrir", async () => {
    const user = userEvent.setup();
    const shift = makeShift({ status: "fechado", closingSeq: 1, closedAt: "2026-12-19T20:00:00.000Z" });
    server.details[SHIFT] = makeDetail(shift);
    const onDone = vi.fn();
    renderPos(<ReopenDialog open onOpenChange={vi.fn()} detail={makeDetail(shift)} onDone={onDone} />);
    const dialog = await screen.findByRole("dialog", { name: "Reabrir o turno" });
    expect(within(dialog).getByText(/O fechamento 1 deixa de valer/u)).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Reabrir o turno" });
    await user.type(within(dialog).getByLabelText("Motivo"), "curto");
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Motivo"), " demais, contagem errada");
    await expectNoAxeViolations(document.body);
    await user.click(confirm);
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(server.last("POST", /\/reopen$/u)!.arg).toMatchObject({ previewHash: HASH_REABRIR, reason: "curto demais, contagem errada" });
  });

  it("aceitar divergência: estado e números não mudam; manda motivo e o hash", async () => {
    const user = userEvent.setup();
    const shift = makeShift({ status: "divergente", closingSeq: 1, closedAt: "2026-12-19T20:00:00.000Z" });
    server.details[SHIFT] = makeDetail(shift);
    renderPos(<AcceptDivergenceDialog open onOpenChange={vi.fn()} detail={makeDetail(shift)} onDone={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Aceitar a divergência" });
    expect(within(dialog).getByText(/O estado do turno e os números não mudam/u)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText("Motivo"), "Diferença conferida com o gerente");
    await user.click(within(dialog).getByRole("button", { name: "Aceitar a divergência" }));
    await waitFor(() => expect(server.last("POST", /\/accept-divergence$/u)!.arg).toMatchObject({ previewHash: HASH_ACEITAR, reason: "Diferença conferida com o gerente" }));
    await expectNoAxeViolations(document.body);
  });
});
