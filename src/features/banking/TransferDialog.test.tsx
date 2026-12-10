import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import { TransferDialog } from "./TransferDialog";
import { ACCOUNTS, BALANCES, CAIXA_ID, ITAU_ID, TODAY } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const mocked = apiMock(api);

function renderDialog(props: Partial<React.ComponentProps<typeof TransferDialog>> = {}) {
  const onOpenChange = vi.fn();
  const onDone = vi.fn();
  const view = renderWithClient(
    <TransferDialog open onOpenChange={onOpenChange} accounts={ACCOUNTS} balances={BALANCES.accounts} today={TODAY} onDone={onDone} {...props} />,
  );
  return { ...view, onOpenChange, onDone };
}

async function fill(dialog: HTMLElement, from: string, to: string, value: string) {
  const user = userEvent.setup();
  await user.selectOptions(within(dialog).getByLabelText("Sai da conta"), from);
  await user.selectOptions(within(dialog).getByLabelText("Entra na conta"), to);
  await user.type(within(dialog).getByLabelText("Valor"), value);
  return user;
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  routeApi(mocked, { post: () => ok({ transfer: { id: "t1" }, entries: [] }) });
});

describe("Transferência entre contas (F3-I2)", () => {
  it("abre com a data de hoje e a descrição padrão", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    expect(within(dialog).getByLabelText("Data")).toHaveValue(TODAY);
    expect(within(dialog).getByLabelText("Descrição")).toHaveValue("Transferência entre contas");
  });

  it("a mesma conta nos dois lados desabilita o botão e explica", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    const user = await fill(dialog, ITAU_ID, ITAU_ID, "100,00");
    const button = within(dialog).getByRole("button", { name: "Transferir" });
    expect(button).toBeDisabled();
    expect(within(dialog).getByText("Escolha contas diferentes.")).toBeInTheDocument();
    expect(button).toHaveAccessibleDescription("Escolha contas diferentes.");
    await user.selectOptions(within(dialog).getByLabelText("Entra na conta"), CAIXA_ID);
    expect(button).toBeEnabled();
    expect(within(dialog).queryByText("Escolha contas diferentes.")).not.toBeInTheDocument();
  });

  it("FIX-TELAS1 item 10: os selects Sai/Entra ligam a mensagem de erro por aria-describedby", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Transferir" }));
    const from = within(dialog).getByLabelText("Sai da conta");
    expect(from).toHaveAccessibleDescription(/Escolha a conta de origem\./u);
    expect(within(dialog).getByLabelText("Entra na conta")).toHaveAccessibleDescription(/Escolha a conta de destino\./u);
  });

  it("contas de origem pré-escolhida (vindo do cartão)", async () => {
    renderDialog({ fromAccountId: CAIXA_ID });
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    expect(within(dialog).getByLabelText("Sai da conta")).toHaveValue(CAIXA_ID);
  });

  it("mostra o saldo de hoje da conta de origem e avisa quando vai ficar negativo, sem impedir", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    const user = await fill(dialog, CAIXA_ID, ITAU_ID, "200,00");
    expect(within(dialog).getByText("Saldo hoje: R$ 123,45")).toBeInTheDocument();
    expect(within(dialog).getByText("A conta de origem vai ficar com saldo negativo.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Transferir" })).toBeEnabled();
    await user.clear(within(dialog).getByLabelText("Valor"));
    await user.type(within(dialog).getByLabelText("Valor"), "100,00");
    expect(within(dialog).queryByText("A conta de origem vai ficar com saldo negativo.")).not.toBeInTheDocument();
  });

  it("valor zerado ou inválido não envia", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    const user = await fill(dialog, ITAU_ID, CAIXA_ID, "0,00");
    await user.click(within(dialog).getByRole("button", { name: "Transferir" }));
    expect(await within(dialog).findByText("O valor precisa ser maior que zero.")).toBeInTheDocument();
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it("envia centavos inteiros, a data e a chave", async () => {
    const { onDone, onOpenChange } = renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    const user = await fill(dialog, ITAU_ID, CAIXA_ID, "350,00");
    await user.click(within(dialog).getByRole("button", { name: "Transferir" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(mocked.post).toHaveBeenCalledTimes(1);
    expect(mocked.post).toHaveBeenCalledWith(
      "/api/finance/transfers",
      expect.objectContaining({ fromAccountId: ITAU_ID, toAccountId: CAIXA_ID, amountCents: 35_000, transferDate: TODAY, description: "Transferência entre contas", idempotencyKey: expect.stringMatching(/^transferencia_/u) }),
      expect.anything(),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("clique duplo em Transferir manda uma requisição só enquanto a primeira não terminou", async () => {
    let release: () => void = () => undefined;
    mocked.post.mockImplementation(() => new Promise((resolve) => { release = () => resolve(ok({ transfer: { id: "t1" }, entries: [] })); }));
    const { onDone } = renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    const user = await fill(dialog, ITAU_ID, CAIXA_ID, "350,00");
    await user.dblClick(within(dialog).getByRole("button", { name: "Transferir" }));
    expect(mocked.post).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(mocked.post).toHaveBeenCalledTimes(1);
  });

  it("falha de rede e nova tentativa levam a mesma chave", async () => {
    let calls = 0;
    mocked.post.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw apiError(500, "INTERNAL", "Falha passageira.");
      return ok({ transfer: { id: "t1" }, entries: [] });
    });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    const user = await fill(dialog, ITAU_ID, CAIXA_ID, "10,00");
    await user.click(within(dialog).getByRole("button", { name: "Transferir" }));
    await within(dialog).findByRole("alert");
    await user.click(within(dialog).getByRole("button", { name: "Transferir" }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledTimes(2));
    expect((mocked.post.mock.calls[0]![1] as { idempotencyKey: string }).idempotencyKey)
      .toBe((mocked.post.mock.calls[1]![1] as { idempotencyKey: string }).idempotencyKey);
  });

  it("erro do servidor aparece com a mensagem dele", async () => {
    mocked.post.mockImplementation(async () => {
      throw apiError(409, "FINANCE_ACCOUNT_INACTIVE", "A conta de destino está desativada.");
    });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    const user = await fill(dialog, ITAU_ID, CAIXA_ID, "10,00");
    await user.click(within(dialog).getByRole("button", { name: "Transferir" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A conta de destino está desativada.");
  });

  it("só uma conta ativa: avisa que precisa de duas", async () => {
    renderDialog({ accounts: ACCOUNTS.slice(0, 1) });
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    expect(within(dialog).getByText("Para transferir, cadastre pelo menos duas contas.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Transferir" })).toBeDisabled();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    const { container } = renderDialog();
    await screen.findByRole("dialog", { name: "Transferir entre contas" });
    await expectNoAxeViolations(container.ownerDocument.body);
  });
});
