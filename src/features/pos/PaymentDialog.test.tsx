import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";

import { PaymentDialog, type PaymentDialogProps } from "./PaymentDialog";
import { SHIFT, TERMINAL, apiError, fakeApi, installPosFake, newPosFake, renderPos, type FakePos } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;

function renderDialog(props: Partial<PaymentDialogProps> = {}) {
  const onConfirm = vi.fn();
  const view = renderPos(
    <PaymentDialog open onOpenChange={vi.fn()} totalCents={4990} estimated={false} offline={false} terminalId={TERMINAL} shiftId={SHIFT}
      cartRef="carrinho-sintetico-0001" submitting={false} onConfirm={onConfirm} {...props} />,
  );
  return { onConfirm, ...view };
}

async function chooseCredit(user: ReturnType<typeof userEvent.setup>) {
  const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
  await user.selectOptions(within(dialog).getByLabelText("Forma 1"), "credito");
  return dialog;
}

describe("PaymentDialog — várias formas, troco e TEF com estado (F5-D7)", () => {
  beforeEach(() => {
    server = newPosFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
  });

  it("troco é a única conta local: dinheiro a mais vira troco e vai para o servidor conferir", async () => {
    const user = userEvent.setup();
    const { onConfirm } = renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    const amount = within(dialog).getByLabelText("Valor da forma 1");
    await user.clear(amount);
    await user.type(amount, "50,00");
    expect(within(dialog).getByText(/Troco/u).closest("div")).toHaveTextContent(/R\$\s*0,10/u);
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    expect(onConfirm).toHaveBeenCalledWith([{ method: "dinheiro", amountCents: 5000 }], 10);
  });

  it("pagamento menor que o total não confirma e diz quanto falta", async () => {
    const user = userEvent.setup();
    const { onConfirm } = renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    const amount = within(dialog).getByLabelText("Valor da forma 1");
    await user.clear(amount);
    await user.type(amount, "10,00");
    expect(within(dialog).getByText(/Falta/u).closest("div")).toHaveTextContent(/R\$\s*39,90/u);
    expect(within(dialog).getByRole("button", { name: "Finalizar venda" })).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("cartão com TEF: cobra na maquininha e mostra Aprovada — NSU; a venda leva o id da cobrança", async () => {
    const user = userEvent.setup();
    const { onConfirm } = renderDialog();
    const dialog = await chooseCredit(user);
    await user.click(within(dialog).getByRole("button", { name: "Cobrar no cartão a forma 1" }));
    expect(await within(dialog).findByText("Aprovada — NSU 123456")).toBeInTheDocument();
    expect(server.last("POST", /\/api\/pos\/v2\/tef\/transactions$/u)?.arg).toMatchObject({ terminalId: TERMINAL, shiftId: SHIFT, cartRef: "carrinho-sintetico-0001", method: "credito", installments: 1, amountCents: 4990 });
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    expect(onConfirm).toHaveBeenCalledWith([expect.objectContaining({ method: "credito", amountCents: 4990, tefTransactionId: expect.any(String) })], 0);
  });

  // F5-J2-FIX: o e2e achou que a venda no débito aprovada na maquininha não finalizava — a tela mandava `installments: 1` no
  // débito e o servidor (FIX-F5-O4) recusa parcela fora do crédito ("parcelas só no cartão de crédito").
  it("débito aprovado na maquininha: a venda vai SEM parcelas (parcela só no crédito)", async () => {
    const user = userEvent.setup();
    const { onConfirm } = renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    await user.selectOptions(within(dialog).getByLabelText("Forma 1"), "debito");
    await user.click(within(dialog).getByRole("button", { name: "Cobrar no cartão a forma 1" }));
    expect(await within(dialog).findByText("Aprovada — NSU 123456")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const [payments] = onConfirm.mock.calls[0]!;
    expect(payments).toEqual([{ method: "debito", amountCents: 4990, tefTransactionId: expect.any(String) }]);
  });

  it("débito sem maquininha ligada (só registrado): também sem parcelas", async () => {
    const user = userEvent.setup();
    server.tefConnection = { provider: "nenhum", connected: false, simulator: false, message: "Pronto, aguardando credencial: configure a maquininha (provedor de TEF) para cobrar no cartão pelo caixa." };
    const { onConfirm } = renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    await user.selectOptions(within(dialog).getByLabelText("Forma 1"), "debito");
    expect(await within(dialog).findByText(/aguardando credencial/u)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    expect(onConfirm).toHaveBeenCalledWith([{ method: "debito", amountCents: 4990 }], 0);
  });

  it("TEF incerta bloqueia nova cobrança", async () => {
    const user = userEvent.setup();
    server.tefStartStatus = "incerta";
    const { onConfirm } = renderDialog();
    const dialog = await chooseCredit(user);
    await user.click(within(dialog).getByRole("button", { name: "Cobrar no cartão a forma 1" }));
    expect(await within(dialog).findByText("Situação incerta — consultando, não cobre de novo")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cobrar no cartão a forma 1" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Finalizar venda" })).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Consultar a maquininha" }));
    await waitFor(() => expect(server.last("POST", /\/api\/pos\/v2\/tef\/transactions\/[^/]+\/check$/u)).toBeTruthy());
    expect(server.all("POST", /\/api\/pos\/v2\/tef\/transactions$/u)).toHaveLength(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("TEF negada mostra o motivo e deixa tentar de novo", async () => {
    const user = userEvent.setup();
    server.tefStartStatus = "negada";
    renderDialog();
    const dialog = await chooseCredit(user);
    await user.click(within(dialog).getByRole("button", { name: "Cobrar no cartão a forma 1" }));
    expect(await within(dialog).findByText("Negada — Saldo insuficiente")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cobrar no cartão a forma 1" })).toBeEnabled();
  });

  it("sem maquininha ligada: o cartão é só registrado, com o aviso", async () => {
    const user = userEvent.setup();
    server.tefConnection = { provider: "nenhum", connected: false, simulator: false, message: "Pronto, aguardando credencial: configure a maquininha (provedor de TEF) para cobrar no cartão pelo caixa." };
    const { onConfirm } = renderDialog();
    const dialog = await chooseCredit(user);
    expect(await within(dialog).findByText(/aguardando credencial/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Cobrar no cartão a forma 1" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    expect(onConfirm).toHaveBeenCalledWith([{ method: "credito", amountCents: 4990, installments: 1 }], 0);
  });

  it("G-07: cartão escolhido com a consulta da maquininha ainda carregando — não libera o registro sem cobrança", async () => {
    const user = userEvent.setup();
    server.holds.push({ method: "GET", path: /\/api\/pos\/v2\/tef\/connection$/u });
    const { onConfirm } = renderDialog();
    const dialog = await chooseCredit(user);
    expect(within(dialog).getByText("Verificando a maquininha…")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Finalizar venda" })).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("G-07: consulta da maquininha com erro — avisa, oferece tentar de novo e não registra o cartão sem cobrança", async () => {
    const user = userEvent.setup();
    server.failures.push({ method: "GET", path: /\/api\/pos\/v2\/tef\/connection$/u, error: apiError(503, "POS_TEF_UNAVAILABLE", "A maquininha não respondeu."), once: true });
    const { onConfirm } = renderDialog();
    const dialog = await chooseCredit(user);
    expect(await within(dialog).findByText(/Não foi possível consultar a maquininha/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Finalizar venda" })).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Tentar de novo" }));
    expect(await within(dialog).findByRole("button", { name: "Cobrar no cartão a forma 1" })).toBeEnabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("nunca pede número do cartão, CVV nem validade", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await chooseCredit(user);
    expect(within(dialog).queryByLabelText(/n[úu]mero do cart[ãa]o|cvv|validade/iu)).toBeNull();
  });

  it("acessibilidade: sem violação", async () => {
    const user = userEvent.setup();
    renderDialog();
    await chooseCredit(user);
    await expectNoAxeViolations(document.body);
  });
});
