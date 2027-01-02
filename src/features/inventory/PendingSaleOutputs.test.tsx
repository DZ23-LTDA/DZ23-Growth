import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import type { PendingSaleOutput, PendingSaleOutputLine, PendingSaleOutputsPage } from "./api";
import { PendingSaleOutputs } from "./PendingSaleOutputs";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

/* PEND-278: vendas antigas em que a mercadoria não saiu do estoque. Nada é automático. Dados SINTETICOS. */
const PATH = "/api/sales/pending-stock-outputs";
const linha = (extra: Partial<PendingSaleOutputLine> = {}): PendingSaleOutputLine => ({ productId: "p1", productName: "Caneta SINTETICO", qtyMilli: 2_000, correction: null, returned: null, takesByDefault: true, onHandMilli: 10_000, ...extra });
const venda = (n: number, extra: Partial<PendingSaleOutput> = {}): PendingSaleOutput => ({
  saleId: `00000000-0000-4000-8000-00000000000${n}`, number: n, issueDate: "2026-11-10", customerName: `Cliente SINTETICO ${n}`, source: "contrato",
  lines: [linha()], problem: null, previewHash: String(n).repeat(64), ...extra,
});
const mocked = apiMock(api);
let pages: Record<string, PendingSaleOutputsPage>;
let posts: Array<{ path: string; body: unknown }>;
let failure: Error | null;

beforeEach(() => {
  for (const fn of [...Object.values(mocked), ...Object.values(toasts)]) fn.mockReset();
  posts = [];
  failure = null;
  pages = { "": { items: [venda(1), venda(2)], next: null } };
  setViewport(390);
  routeApi(mocked, {
    get: (_path, arg) => ({ success: true, data: pages[(arg as { query?: { after?: string } } | undefined)?.query?.after ?? ""] }),
    post: (path, body) => {
      posts.push({ path, body });
      if (failure) throw failure;
      pages = { "": { items: pages[""]!.items.filter((sale) => !path.includes(sale.saleId)), next: null } };
      return { success: true, data: {} };
    },
  });
});

async function procurar() {
  const user = userEvent.setup();
  renderWithClient(<PendingSaleOutputs />);
  expect(mocked.get).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Procurar vendas" }));
  return { user, panel: await screen.findByRole("dialog", { name: "Vendas sem baixa de estoque" }) };
}

const contado = linha({ productId: "p2", productName: "Lápis SINTETICO", qtyMilli: 1_000, correction: { kind: "contagem", on: "2026-12-01" }, takesByDefault: false, onHandMilli: 5_000 });

describe("Vendas sem baixa de estoque (PEND-278)", () => {
  it("só procura quando a pessoa pede; mostra o saldo antes e depois, a contagem e em que mês o custo entra", async () => {
    pages[""]!.items = [venda(1, { lines: [linha(), contado] })];
    const { user, panel } = await procurar();
    expect(await within(panel).findByText("Venda 1 · Cliente SINTETICO 1 · 10/11/2026")).toBeInTheDocument();
    expect(within(panel).getByText("O custo do que sair entra no resultado deste mês, não no mês da venda.")).toBeInTheDocument();
    expect(within(panel).getByRole("checkbox", { name: "Tirar 2 de Caneta SINTETICO" })).toBeChecked();
    expect(within(panel).getByText("Saldo hoje: 10. Depois: 8.")).toBeInTheDocument();
    const lapis = within(panel).getByRole("checkbox", { name: "Tirar 1 de Lápis SINTETICO" });
    expect(lapis).not.toBeChecked();
    expect(within(panel).getByText("Este produto foi contado em 01/12/2026, depois da venda. A mercadoria já deve estar descontada.")).toBeInTheDocument();
    expect(within(panel).getByText("Saldo hoje: 5. Depois: 5.")).toBeInTheDocument();
    await user.click(lapis);
    expect(within(panel).getByText("Saldo hoje: 5. Depois: 4.")).toBeInTheDocument();
    await expectNoAxeViolations(panel);
  });

  it("completa só a venda escolhida, com a prévia e a escolha que a pessoa fez, e ela sai da lista", async () => {
    pages[""]!.items[1] = venda(2, { lines: [linha(), contado] });
    const { user, panel } = await procurar();
    await user.click((await within(panel).findAllByRole("checkbox", { name: "Tirar 2 de Caneta SINTETICO" }))[1]!);
    await user.click(within(panel).getByRole("checkbox", { name: "Tirar 1 de Lápis SINTETICO" }));
    await user.click(within(panel).getByRole("button", { name: "Completar a venda 2" }));
    await waitFor(() => expect(within(panel).queryByText(/^Venda 2 /u)).toBeNull());
    expect(posts).toEqual([{ path: `${PATH}/${venda(2).saleId}/complete`, body: { previewHash: "2".repeat(64), items: [{ productId: "p1", takeFromStock: false }, { productId: "p2", takeFromStock: true }] } }]);
    expect(within(panel).getByText(/^Venda 1 /u)).toBeInTheDocument();
    expect(toasts.success).toHaveBeenCalledWith("Venda 2 completada.");
  });

  it("quando nada sai, o botão diz isso; dois cliques mandam um pedido só", async () => {
    pages[""]!.items = [venda(1, { lines: [contado] })];
    const { user, panel } = await procurar();
    await user.dblClick(await within(panel).findByRole("button", { name: "Completar sem mexer no estoque a venda 1" }));
    expect(await within(panel).findByText("Nenhuma venda sem baixa de estoque.")).toBeInTheDocument();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject({ items: [{ productId: "p2", takeFromStock: false }] });
  });

  it("avisa sobre acerto à mão, devolução e falta de saldo", async () => {
    pages[""]!.items = [venda(1, { lines: [linha({ correction: { kind: "ajuste", on: "2026-12-02" }, takesByDefault: false }), linha({ productId: "p3", productName: "Bola SINTETICO", returned: "tudo", takesByDefault: false }),
      linha({ productId: "p4", productName: "Rede SINTETICO", returned: "parte" }), linha({ productId: "p5", productName: "Apito SINTETICO", onHandMilli: 1_000 })] })];
    const { panel } = await procurar();
    expect(await within(panel).findByText(/^O estoque deste produto foi acertado à mão em 02\/12\/2026/u)).toBeInTheDocument();
    expect(within(panel).getByText(/^O cliente devolveu tudo\./u)).toBeInTheDocument();
    expect(within(panel).getByText(/^O cliente devolveu uma parte\./u)).toBeInTheDocument();
    expect(within(panel).getByText("Saldo hoje: 1. Não dá para tirar 2.")).toBeInTheDocument();
  });

  it("recusa do servidor aparece com o número da venda, e a lista é lida de novo", async () => {
    failure = apiError(409, "INVENTORY_PREVIEW_STALE", "A venda ou o estoque mudou depois da lista.");
    const { user, panel } = await procurar();
    await user.click(await within(panel).findByRole("button", { name: "Completar a venda 1" }));
    expect(await within(panel).findByText(/^Venda 1: Isto mudou depois da prévia/u)).toBeInTheDocument();
    await waitFor(() => expect(mocked.get).toHaveBeenCalledTimes(2));
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("venda com problema diz o motivo e não oferece o botão; segue para as próximas", async () => {
    pages = { "": { items: [venda(1, { lines: [], problem: "O kit não tem componentes. Complete o cadastro." })], next: "v50" }, v50: { items: [], next: null } };
    const { user, panel } = await procurar();
    expect(await within(panel).findByText("O kit não tem componentes. Complete o cadastro.")).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: /^Completar/u })).toBeNull();
    await user.click(within(panel).getByRole("button", { name: "Ver as próximas vendas" }));
    expect(await within(panel).findByText("Não há mais vendas sem baixa.")).toBeInTheDocument();
  });
});
