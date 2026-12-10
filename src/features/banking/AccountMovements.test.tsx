import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import { AccountMovements } from "./AccountMovements";
import { account, ITAU_ID, ledger } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const mocked = apiMock(api);
const ITAU = account({ id: ITAU_ID });
const LEDGER_PATH = `/api/finance/bank-accounts/${ITAU_ID}/ledger`;
let queries: Array<Record<string, unknown> | undefined>;

function serve(handler: (query: Record<string, unknown> | undefined) => unknown = () => ledger()) {
  queries = [];
  routeApi(mocked, {
    get: (path, arg) => {
      if (path !== LEDGER_PATH) throw new Error(`GET inesperado ${path}`);
      const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
      queries.push(query);
      return ok(handler(query));
    },
  });
}

function renderPanel() {
  return renderWithClient(<AccountMovements open onOpenChange={() => undefined} account={ITAU} />);
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
});

describe("Movimentos da conta pelo razão (FIX-TELAS3 item 3)", () => {
  it("mostra o período, o saldo inicial, as linhas com saldo corrido e o saldo final", async () => {
    serve();
    renderPanel();
    const dialog = await screen.findByRole("dialog", { name: "Movimentos de Itaú Empresa" });
    expect(await within(dialog).findByText("Período: 01/12/2026 a 09/12/2026")).toBeInTheDocument();
    expect(within(dialog).getByText("Saldo inicial")).toBeInTheDocument();
    expect(within(dialog).getByText("R$ 1.000,00")).toBeInTheDocument();
    const list = within(dialog).getByRole("list", { name: "Movimentos" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(within(items[0]!).getByText("Mensalidade de dezembro")).toBeInTheDocument();
    expect(within(items[0]!).getByText("+ R$ 200,00")).toBeInTheDocument();
    expect(within(items[0]!).getByText(/Saldo R\$\s*1\.200,00/u)).toBeInTheDocument();
    expect(within(items[1]!).getByText("− R$ 150,00")).toBeInTheDocument();
    expect(within(items[1]!).getByText(/Saldo R\$\s*1\.050,00/u)).toBeInTheDocument();
    expect(within(items[2]!).getByText("Transferência")).toBeInTheDocument();
    expect(within(dialog).getByText("Saldo final")).toBeInTheDocument();
    expect(within(dialog).getByText("R$ 750,00")).toBeInTheDocument();
    expect(within(dialog).getByText("Movimento do período")).toBeInTheDocument();
  });

  it("a primeira leitura não manda período (o servidor usa o mês até hoje) e pede página 1 de 50", async () => {
    serve();
    renderPanel();
    await screen.findByText("Mensalidade de dezembro");
    expect(queries[0]).toEqual({ page: 1, pageSize: 50 });
  });

  it("escolher o período manda from e to e volta para a página 1", async () => {
    serve();
    renderPanel();
    const user = userEvent.setup();
    await screen.findByText("Mensalidade de dezembro");
    const from = screen.getByLabelText("De");
    await user.clear(from);
    await user.type(from, "2026-11-01");
    const to = screen.getByLabelText("Até");
    await user.clear(to);
    await user.type(to, "2026-11-30");
    await waitFor(() => expect(queries.at(-1)).toEqual({ from: "2026-11-01", to: "2026-11-30", page: 1, pageSize: 50 }));
  });

  it("pagina: 'Próxima página' pede a página 2 e 'Página anterior' volta", async () => {
    serve((query) => ledger({ total: 120, page: Number(query?.page ?? 1) }));
    renderPanel();
    const user = userEvent.setup();
    expect(await screen.findByText("Página 1 de 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Página anterior" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Próxima página" }));
    expect(await screen.findByText("Página 2 de 3")).toBeInTheDocument();
    expect(queries.at(-1)).toMatchObject({ page: 2, pageSize: 50 });
    await user.click(screen.getByRole("button", { name: "Página anterior" }));
    expect(await screen.findByText("Página 1 de 3")).toBeInTheDocument();
  });

  it("período sem movimento: diz isso e ainda mostra os saldos", async () => {
    serve(() => ledger({ items: [], total: 0, periodCents: 0, closingBalanceCents: 100_000 }));
    renderPanel();
    expect(await screen.findByText("Nenhum movimento neste período.")).toBeInTheDocument();
    expect(screen.getByText("Saldo final")).toBeInTheDocument();
    expect(screen.queryByText(/Página \d+ de/u)).not.toBeInTheDocument();
  });

  it("conta fora do escopo (404): mostra a mensagem do servidor", async () => {
    routeApi(mocked, { get: () => { throw apiError(404, "CASH_FLOW_ACCOUNT_NOT_FOUND", "Conta não encontrada nesta empresa."); } });
    renderPanel();
    expect(await screen.findByText("Conta não encontrada nesta empresa.")).toBeInTheDocument();
  });

  it("perfil sem acesso ao razão: aviso de permissão", async () => {
    routeApi(mocked, { get: () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."); } });
    renderPanel();
    expect(await screen.findByText("O seu perfil não vê os movimentos desta conta.")).toBeInTheDocument();
  });

  it("erro: 'Tentar de novo' busca outra vez", async () => {
    let attempts = 0;
    routeApi(mocked, { get: () => { attempts += 1; if (attempts === 1) throw apiError(500, "INTERNAL", "Falha."); return ok(ledger()); } });
    renderPanel();
    await userEvent.click(await screen.findByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Mensalidade de dezembro")).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    serve();
    const { container } = renderPanel();
    await screen.findByText("Mensalidade de dezembro");
    await expectNoAxeViolations(container.ownerDocument.body);
  });
});
