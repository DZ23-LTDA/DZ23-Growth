import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";

import { AcceptDivergenceDialog } from "./AcceptDivergenceDialog";
import { CashMovementDialog } from "./CashMovementDialog";
import { ClosingDialog } from "./ClosingDialog";
import { OpenShiftDialog } from "./OpenShiftDialog";
import { ReopenDialog } from "./ReopenDialog";
import {
  HASH_ACEITAR, HASH_REABRIR, SHIFT, TERMINAL, apiError, fakeApi, fakePosService, installPosFake, makeDetail, makeShift, makeTerminal, networkError, newPosFake, renderPos,
  type FakePos,
} from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
// FIX-O9 G-02: a fila offline do aparelho fica observável — fechar o turno e movimentar a gaveta nunca podem cair nela.
const mocks = vi.hoisted(() => ({ service: null as null | ReturnType<typeof import("./test-utils").fakePosService> }));
vi.mock("@/services/pos.service", () => ({
  get posService() {
    return mocks.service!.posService;
  },
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;
/** A mensagem de rede do caixa (`posErrorInfo` com `network: true`). */
const SEM_REDE = "Sem conexão com o servidor. Confira a internet e tente de novo.";

describe("Diálogos do turno: abrir, sangria/suprimento, reabrir e aceitar divergência (F5-D7)", () => {
  beforeEach(() => {
    server = newPosFake({ current: null });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
    mocks.service = fakePosService();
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

  it("R27: notas do caixa travadas — mostra o motivo, e o segundo clique abre com a ciência; mudar o formulário pede a ciência de novo", async () => {
    const user = userEvent.setup();
    const travado = () => server.failures.push({ method: "POST", path: /\/api\/pos\/v2\/shifts$/u, error: apiError(409, "POS_SHIFT_FISCAL_NOT_READY", "As notas do caixa não estão saindo pelo DZ23.", {
      readinessHash: HASH_REABRIR, reasons: [{ code: "FISCAL_RELEASE_BLOCKED", model: "nfce", message: "A nota de 2027 ainda não está liberada.", nextStep: "Fale com o seu contador." }] }) });
    travado();
    const onOpened = vi.fn();
    const { container } = renderPos(<OpenShiftDialog terminal={makeTerminal()} defaultOperator="Ana Caixa" onOpened={onOpened} />);
    const form = screen.getByRole("form", { name: "Abrir turno" });
    await user.click(within(form).getByRole("button", { name: "Abrir turno" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("A nota de 2027 ainda não está liberada. Fale com o seu contador.");
    expect(onOpened).not.toHaveBeenCalled();
    await expectNoAxeViolations(container);
    await user.type(within(form).getByLabelText("Operador"), " 2");
    expect(within(form).getByRole("button", { name: "Abrir turno" })).toBeEnabled();
    travado();
    await user.click(within(form).getByRole("button", { name: "Abrir turno" }));
    await user.click(await within(form).findByRole("button", { name: "Abrir turno sem emitir as notas" }));
    await waitFor(() => expect(onOpened).toHaveBeenCalled());
    expect(server.last("POST", /\/api\/pos\/v2\/shifts$/u)!.arg).toMatchObject({ operator: "Ana Caixa 2", acknowledgeFiscalBlock: { readinessHash: HASH_REABRIR } });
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

  /*
   * FIX-O9 G-02 — fechar o caixa e movimentar a gaveta sem internet é PROIBIDO (o plano: "fechar o caixa offline é proibido").
   * Substitui o teste antigo `keeps accounting operations fail-closed while offline` (saiu com `closeRegister` na F5-L1): a rede
   * cai no envio, a tela diz que é a rede, o botão volta, o que foi digitado fica, nada vai para a fila do aparelho e nada finge
   * sucesso. Com a rede de volta, o reenvio usa a MESMA chave (o servidor deduplica; não vira dois lançamentos).
   */
  it("G-02: fechar o turno com a rede caindo falha fechado — mensagem de rede, botão volta, contagem fica, nada na fila", async () => {
    const user = userEvent.setup();
    const shift = makeShift({ status: "fechando" });
    server.current = shift;
    const onDone = vi.fn();
    renderPos(<ClosingDialog open onOpenChange={vi.fn()} shift={shift} canApprove={false} onDone={onDone} />);
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    await within(dialog).findByRole("list", { name: "Contagem por forma" });
    for (const [label, value] of [["Dinheiro", "75,50"], ["Pix", "10,00"], ["Crédito", "49,90"]] as const) {
      await user.type(within(dialog).getByLabelText(`Contado em ${label}`), value);
    }
    server.failures.push({ method: "POST", path: /\/shifts\/[^/]+\/close$/u, error: networkError() });
    const confirm = within(dialog).getByRole("button", { name: "Fechar o turno" });
    await user.click(confirm);

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(SEM_REDE);
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(confirm).not.toHaveAttribute("aria-busy", "true");
    expect(within(dialog).getByLabelText("Contado em Dinheiro")).toHaveValue("75,50");
    expect(within(dialog).queryByRole("region", { name: "Resultado do fechamento" })).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
    expect(mocks.service!.posService.offline.enqueue).not.toHaveBeenCalled();
    expect(server.all("POST", /\/shifts\/[^/]+\/close$/u)).toHaveLength(1);
    expect(server.all("POST", /\/force-close$/u)).toHaveLength(0);
    await expectNoAxeViolations(document.body);

    // A rede volta: o mesmo envio (mesma chave) fecha de verdade, pelo servidor.
    await user.click(confirm);
    expect(await within(dialog).findByRole("region", { name: "Resultado do fechamento" })).toBeInTheDocument();
    const [first, second] = server.all("POST", /\/shifts\/[^/]+\/close$/u).map((call) => (call.arg as Record<string, unknown>).idempotencyKey);
    expect(second).toBe(first);
    expect(mocks.service!.posService.offline.enqueue).not.toHaveBeenCalled();
  });

  for (const type of ["sangria", "suprimento"] as const) {
    const title = type === "sangria" ? "Sangria" : "Suprimento";
    it(`G-02: ${type} com a rede caindo falha fechada — mensagem de rede, valor e motivo ficam, nada na fila nem "registrado"`, async () => {
      const user = userEvent.setup();
      server.current = makeShift();
      renderPos(<CashMovementDialog open onOpenChange={vi.fn()} shift={makeShift()} type={type} />);
      const dialog = await screen.findByRole("dialog", { name: title });
      await user.type(within(dialog).getByLabelText("Valor"), "30,00");
      await user.type(within(dialog).getByLabelText("Motivo"), "Troca de notas");
      server.failures.push({ method: "POST", path: /\/cash-movements$/u, error: networkError() });
      const confirm = within(dialog).getByRole("button", { name: `Registrar ${type}` });
      await user.click(confirm);

      expect(await within(dialog).findByRole("alert")).toHaveTextContent(SEM_REDE);
      await waitFor(() => expect(confirm).toBeEnabled());
      expect(within(dialog).getByLabelText("Valor")).toHaveValue("30,00");
      expect(within(dialog).getByLabelText("Motivo")).toHaveValue("Troca de notas");
      expect(within(dialog).queryByRole("status")).toBeNull();
      expect(mocks.service!.posService.offline.enqueue).not.toHaveBeenCalled();
      expect(server.all("POST", /\/cash-movements$/u)).toHaveLength(1);
      await expectNoAxeViolations(document.body);

      // A rede volta: o reenvio usa a MESMA chave e só então aparece o "registrado".
      await user.click(confirm);
      expect(await within(dialog).findByRole("status")).toHaveTextContent(`${title} de R$ 30,00`);
      const [first, second] = server.all("POST", /\/cash-movements$/u).map((call) => (call.arg as Record<string, unknown>).idempotencyKey);
      expect(second).toBe(first);
      expect(mocks.service!.posService.offline.enqueue).not.toHaveBeenCalled();
    });
  }
});
