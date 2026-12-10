import { useState } from "react";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import { ConnectionLinkPanel } from "./ConnectionLinkPanel";
import { ACCOUNTS, ASAAS_ID, CAIXA_ID, ITAU_ID, connection } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const mocked = apiMock(api);
const PENDING = connection({
  id: "c0000000-0000-4000-8000-000000000009",
  institutionName: "Itaú",
  accounts: [],
  providerAccounts: [
    { providerAccountId: "p1", bankCode: "341", bankName: "Itaú", branch: "1234", number: "56789-0", kind: "corrente" },
    { providerAccountId: "p2", bankCode: "341", bankName: "Itaú", branch: "1234", number: "11111-1", kind: "poupanca" },
  ],
});

function renderPanel(props: Partial<React.ComponentProps<typeof ConnectionLinkPanel>> = {}) {
  const onOpenChange = vi.fn();
  const onLinked = vi.fn();
  const view = renderWithClient(
    <ConnectionLinkPanel
      open
      onOpenChange={onOpenChange}
      connection={PENDING}
      accounts={ACCOUNTS}
      allConnections={[PENDING]}
      canCreateAccounts
      canSync
      onLinked={onLinked}
      {...props}
    />,
  );
  return { ...view, onOpenChange, onLinked };
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  routeApi(mocked, { post: (path) => (path.endsWith("/sync") ? ok({ inserted: 5, duplicates: 0, probableDuplicates: 0 }) : ok(connection({ id: PENDING.id, accounts: [{ providerAccountId: "p1", bankAccountId: ITAU_ID }] }))) });
});

describe("Ligar as contas do banco (F3-I2, consome D3)", () => {
  it("mostra o passo e uma escolha por conta do banco", async () => {
    renderPanel();
    const dialog = await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    expect(within(dialog).getByText("Escolha a conta do DZ23 para cada conta do banco")).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Conta corrente · Ag\. 1234 · Conta 56789-0/u)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Poupança · Ag\. 1234 · Conta 11111-1/u)).toBeInTheDocument();
  });

  it("sugere a conta do DZ23 que tem o mesmo número", async () => {
    renderPanel();
    const dialog = await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    expect(within(dialog).getByLabelText(/Conta 56789-0/u)).toHaveValue(ITAU_ID);
    // sem conta igual: a sugestão é criar uma nova
    expect(within(dialog).getByLabelText(/Conta 11111-1/u)).toHaveValue("nova");
  });

  it("sem permissão para criar conta nova a opção não existe e a escolha fica em branco", async () => {
    renderPanel({ canCreateAccounts: false });
    const dialog = await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    const select = within(dialog).getByLabelText(/Conta 11111-1/u);
    expect(within(select).queryByRole("option", { name: "Criar conta nova no DZ23" })).not.toBeInTheDocument();
    expect(select).toHaveValue("");
  });

  it("conta do DZ23 que já recebe extrato de outro banco fica desabilitada", async () => {
    const other = connection({ id: "c0000000-0000-4000-8000-000000000010", accounts: [{ providerAccountId: "z", bankAccountId: CAIXA_ID }] });
    renderPanel({ allConnections: [PENDING, other] });
    const dialog = await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    const select = within(dialog).getByLabelText(/Conta 56789-0/u);
    expect(within(select).getByRole("option", { name: /Caixa da loja.*já recebe extrato de outro banco/u })).toBeDisabled();
    expect(ASAAS_ID).toBeTruthy();
  });

  it("envia as ligações escolhidas, 'nova' inclusive, e pergunta se atualiza o extrato agora", async () => {
    const { onLinked } = renderPanel();
    const dialog = await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Ligar contas" }));
    await waitFor(() => expect(onLinked).toHaveBeenCalled());
    expect(mocked.post).toHaveBeenCalledWith(
      `/api/finance/bank-connections/${PENDING.id}/accounts`,
      { links: [{ providerAccountId: "p1", bankAccountId: ITAU_ID }, { providerAccountId: "p2", bankAccountId: "nova" }] },
      expect.anything(),
    );
    expect(await within(dialog).findByText("Contas ligadas.")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Atualizar extrato agora" }));
    expect(await within(dialog).findByText("5 lançamentos novos no extrato.")).toBeInTheDocument();
  });

  it("FIX-TELAS1 item 2: depois de ligar, o refetch da conexão não apaga a tela 'Contas ligadas'", async () => {
    const LINKED = connection({
      ...PENDING,
      accounts: [{ providerAccountId: "p1", bankAccountId: ITAU_ID }, { providerAccountId: "p2", bankAccountId: CAIXA_ID }],
    });
    function Harness() {
      const [current, setCurrent] = useState(PENDING);
      return (
        <ConnectionLinkPanel
          open
          onOpenChange={() => undefined}
          connection={current}
          accounts={ACCOUNTS}
          allConnections={[current]}
          canCreateAccounts
          canSync
          onLinked={() => setCurrent(LINKED)}
        />
      );
    }
    renderWithClient(<Harness />);
    const dialog = await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Ligar contas" }));
    expect(await within(dialog).findByText("Contas ligadas.")).toBeInTheDocument();
    // a conexão já veio atualizada (nada pendente): a tela de conclusão continua
    await waitFor(() => expect(within(dialog).getByText("Contas ligadas.")).toBeInTheDocument());
    expect(within(dialog).getByRole("button", { name: "Atualizar extrato agora" })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Atualizar extrato agora" }));
    expect(await within(dialog).findByText("5 lançamentos novos no extrato.")).toBeInTheDocument();
  });

  it("FIX-TELAS1 item 10: a mesma conta do DZ23 não pode ser escolhida para duas contas do banco", async () => {
    renderPanel();
    const dialog = await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    // p1 já vem com a conta do Itaú: na linha da outra conta ela fica desabilitada
    const other = within(dialog).getByLabelText(/Conta 11111-1/u);
    expect(within(other).getByRole("option", { name: /Itaú Empresa/u })).toBeDisabled();
  });

  it("'Não ligar esta conta' tira a conta do envio; sem nenhuma ligação o botão fica desabilitado", async () => {
    renderPanel();
    const dialog = await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    const user = userEvent.setup();
    await user.selectOptions(within(dialog).getByLabelText(/Conta 56789-0/u), "skip");
    await user.click(within(dialog).getByRole("button", { name: "Ligar contas" }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalled());
    expect((mocked.post.mock.calls[0]![1] as { links: unknown[] }).links).toEqual([{ providerAccountId: "p2", bankAccountId: "nova" }]);
  });

  it("todas em 'Não ligar': botão desabilitado", async () => {
    renderPanel();
    const dialog = await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    const user = userEvent.setup();
    await user.selectOptions(within(dialog).getByLabelText(/Conta 56789-0/u), "skip");
    await user.selectOptions(within(dialog).getByLabelText(/Conta 11111-1/u), "skip");
    expect(within(dialog).getByRole("button", { name: "Ligar contas" })).toBeDisabled();
  });

  it("conta que já estava ligada aparece só como informação", async () => {
    const linked = connection({ ...PENDING, accounts: [{ providerAccountId: "p1", bankAccountId: ITAU_ID }] });
    renderPanel({ connection: linked, allConnections: [linked] });
    const dialog = await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    expect(within(dialog).getByText("Ligada a Itaú Empresa")).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/Conta 56789-0/u)).not.toBeInTheDocument();
  });

  it("erro do servidor (409) aparece com a mensagem dele", async () => {
    mocked.post.mockImplementation(async () => {
      throw apiError(409, "BANK_CONNECTION_ACCOUNT_IN_USE", "Esta conta já recebe extrato de outra conexão do Open Finance. Desligue a outra conexão antes.");
    });
    renderPanel();
    const dialog = await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Ligar contas" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Desligue a outra conexão antes.");
  });

  it("sem violação de acessibilidade (axe)", async () => {
    const { container } = renderPanel();
    await screen.findByRole("dialog", { name: "Ligar as contas do banco" });
    await expectNoAxeViolations(container.ownerDocument.body);
  });
});
