import { useState } from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import { BankAccountForm } from "./BankAccountForm";
import { TODAY, account } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const mocked = apiMock(api);

function renderForm(props: Partial<React.ComponentProps<typeof BankAccountForm>> = {}) {
  const onOpenChange = vi.fn();
  const onSaved = vi.fn();
  const view = renderWithClient(
    <BankAccountForm open onOpenChange={onOpenChange} account={null} today={TODAY} onSaved={onSaved} {...props} />,
  );
  return { ...view, onOpenChange, onSaved };
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  routeApi(mocked, { post: () => ok({ bankAccount: account({ id: "novo" }) }), patch: () => ok({ bankAccount: account() }) });
});

describe("Formulário de conta (F3-I2)", () => {
  it("nova conta: campos com rótulo, data de abertura de hoje e saldo inicial zerado", async () => {
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    expect(within(dialog).getByLabelText("Nome da conta")).toHaveValue("");
    expect(within(dialog).getByLabelText("Tipo de conta")).toHaveValue("corrente");
    expect(within(dialog).getByLabelText("Saldo inicial")).toHaveValue("0,00");
    expect(within(dialog).getByLabelText("Data de abertura")).toHaveValue(TODAY);
    expect(within(dialog).getByLabelText("Conta principal")).not.toBeChecked();
  });

  it("nome obrigatório: não envia e foca o campo", async () => {
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar conta" }));
    expect(await within(dialog).findByText("Digite o nome da conta.")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Nome da conta")).toHaveFocus();
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it("banco com busca por nome: digitar 'itau' sugere e escolher grava o código 341", async () => {
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    const user = userEvent.setup();
    await user.type(within(dialog).getByLabelText("Nome da conta"), "Itaú Empresa");
    const bank = within(dialog).getByRole("combobox", { name: "Banco" });
    await user.type(bank, "itau");
    const option = await within(dialog).findByRole("option", { name: /341.*Itaú/u });
    await user.click(option);
    expect(bank).toHaveValue("341 · Itaú Unibanco");
    await user.type(within(dialog).getByLabelText("Agência"), "1234");
    await user.type(within(dialog).getByLabelText("Número da conta"), "56789-0");
    await user.clear(within(dialog).getByLabelText("Saldo inicial"));
    await user.type(within(dialog).getByLabelText("Saldo inicial"), "1.000,00");
    await user.click(within(dialog).getByRole("button", { name: "Salvar conta" }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledTimes(1));
    expect(mocked.post).toHaveBeenCalledWith(
      "/api/finance/bank-accounts",
      expect.objectContaining({ name: "Itaú Empresa", kind: "corrente", bankCode: "341", branch: "1234", accountNumber: "56789-0", openingBalanceCents: 100_000, openingDate: TODAY, isDefault: false }),
      expect.anything(),
    );
  });

  it("teclado no banco: seta para baixo e Enter escolhem a opção", async () => {
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    const user = userEvent.setup();
    const bank = within(dialog).getByRole("combobox", { name: "Banco" });
    await user.type(bank, "bradesco");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(bank).toHaveValue("237 · Bradesco");
  });

  it("FIX-TELAS1 item 1: código digitado + Enter grava o código e o envio vem depois, com o código certo", async () => {
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    const user = userEvent.setup();
    await user.type(within(dialog).getByLabelText("Nome da conta"), "Itaú Empresa");
    const bank = within(dialog).getByRole("combobox", { name: "Banco" });
    await user.type(bank, "341{Enter}");
    // o primeiro Enter só resolve o banco: nada foi enviado com o código antigo
    expect(mocked.post).not.toHaveBeenCalled();
    expect(bank).toHaveValue("341 · Itaú Unibanco");
    await user.click(within(dialog).getByRole("button", { name: "Salvar conta" }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledTimes(1));
    expect(mocked.post.mock.calls[0]![1]).toMatchObject({ bankCode: "341" });
  });

  it("FIX-TELAS1 item 1: nome digitado que identifica um banco só + Enter também resolve", async () => {
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    const user = userEvent.setup();
    const bank = within(dialog).getByRole("combobox", { name: "Banco" });
    await user.type(bank, "bradesco{Enter}");
    expect(bank).toHaveValue("237 · Bradesco");
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it("FIX-TELAS1 item 1: texto que não vira banco + Enter mostra o erro e não envia a conta", async () => {
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    const user = userEvent.setup();
    await user.type(within(dialog).getByLabelText("Nome da conta"), "Conta X");
    const bank = within(dialog).getByRole("combobox", { name: "Banco" });
    await user.type(bank, "zzzz{Enter}");
    expect(await within(dialog).findByText(/Escolha um banco da lista ou digite o código de 3 dígitos/u)).toBeInTheDocument();
    expect(bank).toHaveAttribute("aria-invalid", "true");
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it("FIX-TELAS1 item 10: a data de hoje chegando depois (saldos carregaram) não apaga o que já foi digitado", async () => {
    function Harness() {
      const [today, setToday] = useState("2026-12-08");
      return (
        <>
          <button type="button" onClick={() => setToday(TODAY)}>virar o dia</button>
          <BankAccountForm open onOpenChange={() => undefined} account={null} today={today} />
        </>
      );
    }
    renderWithClient(<Harness />);
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    const user = userEvent.setup();
    await user.type(within(dialog).getByLabelText("Nome da conta"), "Conta do João");
    fireEvent.click(screen.getByText("virar o dia"));
    expect(within(dialog).getByLabelText("Nome da conta")).toHaveValue("Conta do João");
  });

  it("Caixa (dinheiro) não pede banco, agência nem número", async () => {
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    await userEvent.selectOptions(within(dialog).getByLabelText("Tipo de conta"), "caixa");
    expect(within(dialog).queryByRole("combobox", { name: "Banco" })).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Agência")).not.toBeInTheDocument();
  });

  it("saldo inicial aceita negativo (conta no vermelho)", async () => {
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    const user = userEvent.setup();
    await user.type(within(dialog).getByLabelText("Nome da conta"), "Conta no vermelho");
    await user.clear(within(dialog).getByLabelText("Saldo inicial"));
    await user.type(within(dialog).getByLabelText("Saldo inicial"), "-250,00");
    await user.click(within(dialog).getByRole("button", { name: "Salvar conta" }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalled());
    expect(mocked.post.mock.calls[0]![1]).toMatchObject({ openingBalanceCents: -25_000 });
  });

  it("valor de saldo inválido não envia e explica", async () => {
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    const user = userEvent.setup();
    await user.type(within(dialog).getByLabelText("Nome da conta"), "Conta");
    await user.clear(within(dialog).getByLabelText("Saldo inicial"));
    await user.type(within(dialog).getByLabelText("Saldo inicial"), "abc");
    await user.click(within(dialog).getByRole("button", { name: "Salvar conta" }));
    expect(await within(dialog).findByText("Digite o valor em reais (ex.: 1.250,00).")).toBeInTheDocument();
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it("clique duplo em Salvar manda uma requisição só enquanto a primeira não terminou", async () => {
    let release: () => void = () => undefined;
    mocked.post.mockImplementation(() => new Promise((resolve) => { release = () => resolve(ok({ bankAccount: account({ id: "novo" }) })); }));
    const { onSaved } = renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    const user = userEvent.setup();
    await user.type(within(dialog).getByLabelText("Nome da conta"), "Conta");
    await user.dblClick(within(dialog).getByRole("button", { name: "Salvar conta" }));
    expect(mocked.post).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(mocked.post).toHaveBeenCalledTimes(1);
  });

  it("falha passageira e nova tentativa levam a mesma chave (nada em dobro)", async () => {
    let calls = 0;
    mocked.post.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw apiError(500, "INTERNAL", "Falha passageira.");
      return ok({ bankAccount: account({ id: "novo" }) });
    });
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    const user = userEvent.setup();
    await user.type(within(dialog).getByLabelText("Nome da conta"), "Conta");
    await user.click(within(dialog).getByRole("button", { name: "Salvar conta" }));
    await within(dialog).findByRole("alert");
    await user.click(within(dialog).getByRole("button", { name: "Salvar conta" }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledTimes(2));
    const first = (mocked.post.mock.calls[0]![1] as { idempotencyKey: string }).idempotencyKey;
    const second = (mocked.post.mock.calls[1]![1] as { idempotencyKey: string }).idempotencyKey;
    expect(first).toBe(second);
  });

  it("depois de salvar fecha o painel e avisa quem chamou", async () => {
    const { onOpenChange, onSaved } = renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    await userEvent.type(within(dialog).getByLabelText("Nome da conta"), "Conta");
    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar conta" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: "novo" })));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("editar: mostra os dados, manda só o que mudou e não repete a chave de criação", async () => {
    renderForm({ account: account() });
    const dialog = await screen.findByRole("dialog", { name: "Editar conta" });
    expect(within(dialog).getByLabelText("Nome da conta")).toHaveValue("Itaú Empresa");
    expect(within(dialog).getByRole("combobox", { name: "Banco" })).toHaveValue("341 · Itaú Unibanco");
    expect(within(dialog).getByLabelText("Saldo inicial")).toHaveValue("1.000,00");
    expect(within(dialog).getByLabelText("Conta principal")).toBeChecked();
    const name = within(dialog).getByLabelText("Nome da conta");
    await userEvent.clear(name);
    await userEvent.type(name, "Itaú Matriz");
    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar conta" }));
    await waitFor(() => expect(mocked.patch).toHaveBeenCalledTimes(1));
    expect(mocked.patch).toHaveBeenCalledWith("/api/finance/bank-accounts/11111111-1111-4111-8111-111111111111", { name: "Itaú Matriz" }, expect.anything());
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it("abertura depois do primeiro lançamento: o servidor recusa e a tela diz até quando dá", async () => {
    mocked.patch.mockImplementation(async () => {
      throw apiError(409, "BANK_ACCOUNT_OPENING_AFTER_ENTRIES", "Já há movimentação.", { firstEntryDate: "2026-03-10" });
    });
    renderForm({ account: account() });
    const dialog = await screen.findByRole("dialog", { name: "Editar conta" });
    const date = within(dialog).getByLabelText("Data de abertura");
    await userEvent.clear(date);
    await userEvent.type(date, "2026-06-01");
    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar conta" }));
    const message = await within(dialog).findByText(/primeiro lançamento desta conta é de 10\/03\/2026/u);
    expect(message).toBeInTheDocument();
    expect(date).toHaveAttribute("aria-invalid", "true");
  });

  it("ao fechar com mudança não salva pergunta antes de descartar", async () => {
    const { onOpenChange } = renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    await userEvent.type(within(dialog).getByLabelText("Nome da conta"), "Algo");
    await userEvent.click(within(dialog).getByRole("button", { name: "Fechar" }));
    expect(await screen.findByRole("alertdialog", { name: "Descartar edições?" })).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Descartar" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("sem violação de acessibilidade (axe)", async () => {
    const { container } = renderForm();
    await screen.findByRole("dialog", { name: "Nova conta" });
    await expectNoAxeViolations(container.ownerDocument.body);
  });
});
