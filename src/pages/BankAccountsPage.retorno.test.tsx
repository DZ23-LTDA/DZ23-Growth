import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";
import { expectNoAxeViolations } from "@/test/axe";

import BankAccountsReturnPage from "./BankAccountsPage.retorno";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const mocked = apiMock(api);

function renderReturn(url: string) {
  return renderWithClient(
    <Routes>
      <Route path="/dashboard/bancos/retorno" element={<BankAccountsReturnPage />} />
      <Route path="/dashboard/bancos" element={<p>Tela das contas</p>} />
    </Routes>,
    url,
  );
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
});

describe("Retorno do banco (F3-I2, consome D3)", () => {
  it("conclui a conexão com o state e o code e segue para o passo de ligar as contas", async () => {
    routeApi(mocked, { post: () => ok({ connectionId: "c1", accounts: [], redirectTo: "/dashboard/bancos?conexao=c1" }) });
    renderReturn("/dashboard/bancos/retorno?state=abcdefgh12345&code=xyz");
    expect(screen.getByText("Concluindo a conexão com o banco…")).toBeInTheDocument();
    expect(await screen.findByText("Tela das contas")).toBeInTheDocument();
    expect(mocked.post).toHaveBeenCalledTimes(1);
    expect(mocked.post).toHaveBeenCalledWith("/api/finance/bank-connections/callback", { state: "abcdefgh12345", code: "xyz" }, expect.anything());
  });

  it("endereço sem state ou sem code: explica e não chama o servidor", async () => {
    renderReturn("/dashboard/bancos/retorno?state=abcdefgh12345");
    expect(await screen.findByText("O banco não devolveu os dados da autorização.")).toBeInTheDocument();
    expect(mocked.post).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Voltar para as contas" })).toHaveAttribute("href", "/dashboard/bancos");
  });

  it("retorno vencido ou de outra pessoa: mostra a mensagem do servidor e deixa recomeçar", async () => {
    routeApi(mocked, { post: () => { throw apiError(403, "CONNECT_STATE_INVALID", "O retorno do banco venceu. Comece de novo."); } });
    renderReturn("/dashboard/bancos/retorno?state=abcdefgh12345&code=xyz");
    expect(await screen.findByRole("alert")).toHaveTextContent("O retorno do banco venceu. Comece de novo.");
    expect(screen.getByRole("link", { name: "Voltar para as contas" })).toBeInTheDocument();
  });

  it("provedor sem credencial no retorno: 'Pronto, aguardando credencial'", async () => {
    routeApi(mocked, { post: () => { throw apiError(503, "BANKING_NOT_CONFIGURED", "texto"); } });
    renderReturn("/dashboard/bancos/retorno?state=abcdefgh12345&code=xyz");
    expect(await screen.findByText("Pronto, aguardando credencial")).toBeInTheDocument();
  });

  it("não repete a chamada quando a tela remonta (retorno é de uso único)", async () => {
    routeApi(mocked, { post: () => ok({ connectionId: "c1", accounts: [], redirectTo: "/dashboard/bancos?conexao=c1" }) });
    const { rerender } = renderReturn("/dashboard/bancos/retorno?state=abcdefgh12345&code=xyz");
    await screen.findByText("Tela das contas");
    rerender(<p />);
    await waitFor(() => expect(mocked.post).toHaveBeenCalledTimes(1));
  });

  it("sem violação de acessibilidade (axe) no erro", async () => {
    const { container } = renderReturn("/dashboard/bancos/retorno");
    await screen.findByText("O banco não devolveu os dados da autorização.");
    await expectNoAxeViolations(container);
    expect(userEvent).toBeTruthy();
  });
});
