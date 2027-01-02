import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import type { PendingSaleReturn, PendingSaleReturnLine, PendingSaleReturnsPage } from "./api";
import { PendingSaleReturns } from "./PendingSaleReturns";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

/* PEND-328: a pessoa decide o que voltou para a prateleira. Dados SINTETICOS. */
const line = (extra: Partial<PendingSaleReturnLine> = {}): PendingSaleReturnLine => ({ productId: "p1", productName: "Caneta SINTETICO", qtyMilli: 2_000, correction: null, returnsByDefault: true, onHandMilli: 5_000, ...extra });
const back = (n: number, lines = [line()], problem: string | null = null): PendingSaleReturn => ({
  returnId: `00000000-0000-4000-8000-00000000000${n}`, saleId: `00000000-0000-4000-9000-00000000000${n}`, number: n, returnedOn: "2026-12-10", customerName: `Cliente SINTETICO ${n}`, lines, problem, previewHash: String(n).repeat(64),
});
const mocked = apiMock(api);
let page: PendingSaleReturnsPage;
let posts: Array<{ path: string; body: unknown }>;
let failure: Error | null;

beforeEach(() => {
  for (const fn of [...Object.values(mocked), ...Object.values(toasts)]) fn.mockReset();
  posts = [];
  failure = null;
  page = { items: [back(1), back(2)], next: null };
  setViewport(390);
  routeApi(mocked, {
    get: () => ({ success: true, data: page }),
    post: (path, body) => {
      posts.push({ path, body });
      if (failure) throw failure;
      page = { items: page.items.filter((item) => !path.includes(item.returnId)), next: null };
      return { success: true, data: {} };
    },
  });
});

async function procurar() {
  const user = userEvent.setup();
  renderWithClient(<PendingSaleReturns />);
  expect(mocked.get).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Procurar devoluções" }));
  return { user, panel: await screen.findByRole("dialog", { name: "Devoluções de clientes" }) };
}

describe("Devoluções de clientes no estoque (PEND-328)", () => {
  it("mostra o saldo antes e depois, sugere não mexer quando já houve acerto e grava a escolha de cada produto", async () => {
    page.items = [back(1, [line(), line({ productId: "p2", productName: "Lápis SINTETICO", qtyMilli: 1_000, correction: { kind: "entrada", on: "2026-12-11" }, returnsByDefault: false })]), back(2)];
    const { user, panel } = await procurar();
    expect(await within(panel).findByText("Venda 1 · Cliente SINTETICO 1 · devolvida em 10/12/2026")).toBeInTheDocument();
    expect(within(panel).getAllByText("Saldo hoje: 5. Depois: 7.")).toHaveLength(2);
    expect(within(panel).getByRole("checkbox", { name: "Voltar 1 de Lápis SINTETICO" })).not.toBeChecked();
    expect(within(panel).getByText("Uma entrada deste produto foi lançada à mão em 11/12/2026. O que voltou já pode estar no saldo.")).toBeInTheDocument();
    await expectNoAxeViolations(panel);
    await user.click(within(panel).getByRole("button", { name: "Voltar ao estoque, venda 1" }));
    await waitFor(() => expect(within(panel).queryByText(/^Venda 1 /u)).toBeNull());
    expect(posts).toEqual([{ path: `/api/sales/pending-stock-returns/${back(1).returnId}/sales/${back(1).saleId}/complete`,
      body: { previewHash: "1".repeat(64), items: [{ productId: "p1", putBack: true }, { productId: "p2", putBack: false }] } }]);
    expect(within(panel).getByText(/^Venda 2 /u)).toBeInTheDocument();
    expect(toasts.success).toHaveBeenCalledWith("Devolução da venda 1 concluída.");
  });

  it("com defeito: desmarca, o botão diz que nada muda, e dois cliques mandam um pedido só", async () => {
    page.items = [back(1)];
    const { user, panel } = await procurar();
    await user.click(await within(panel).findByRole("checkbox", { name: "Voltar 2 de Caneta SINTETICO" }));
    await user.dblClick(within(panel).getByRole("button", { name: "Concluir sem mexer no estoque, venda 1" }));
    expect(await within(panel).findByText("Nenhuma devolução para decidir.")).toBeInTheDocument();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject({ items: [{ productId: "p1", putBack: false }] });
  });

  it("contagem em andamento tira o botão; recusa do servidor aparece com o número da venda", async () => {
    page.items = [back(1, [line()], "Há uma contagem de estoque em andamento com: Caneta SINTETICO."), back(2)];
    failure = apiError(409, "INVENTORY_PREVIEW_STALE", "A devolução ou o estoque mudou depois da lista.");
    const { user, panel } = await procurar();
    expect(await within(panel).findByText(/^Há uma contagem de estoque em andamento/u)).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Voltar ao estoque, venda 1" })).toBeNull();
    await user.click(within(panel).getByRole("button", { name: "Voltar ao estoque, venda 2" }));
    expect(await within(panel).findByText(/^Venda 2: /u)).toBeInTheDocument();
    await waitFor(() => expect(mocked.get).toHaveBeenCalledTimes(2));
  });
});
