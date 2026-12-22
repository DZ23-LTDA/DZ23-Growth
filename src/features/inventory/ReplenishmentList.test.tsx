import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";

import { ReplenishmentList } from "./ReplenishmentList";
import { id, inventoryRoutes, newFake, PROD_CAFE, REPLENISHMENT_ITEMS, type FakeInventory } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/catalog/lookups", async () => (await import("./test-fixtures")).catalogLookupsMock());
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

const mocked = apiMock(api);
let server: FakeInventory;

function setup(partial: Partial<FakeInventory> = {}, width = 1280, filters = {}) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<ReplenishmentList filters={filters} />, "/dashboard/estoque?aba=indicadores");
}

const SECOND = { ...REPLENISHMENT_ITEMS[0]!, productId: id(14), productName: "Filtro de papel SINTETICO", suggestedMilli: 5_000 };

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
});

describe("Indicadores — reposição (F5-F3)", () => {
  it("mostra disponível, a receber, mínimo, máximo e a sugestão do servidor", async () => {
    setup();
    const table = await screen.findByRole("table", { name: "Reposição" });
    const coffee = within(table).getByRole("row", { name: /Café torrado/u });
    expect(within(coffee).getByText("7 PCT")).toBeInTheDocument();
    expect(within(coffee).getByText("24 PCT")).toBeInTheDocument();
    expect(within(coffee).getByText("Comprar")).toBeInTheDocument();
    expect(screen.getByText(/valem para a empresa toda/u)).toBeInTheDocument();
  });

  it("Criar pedido leva os itens sugeridos", async () => {
    setup({ replenishment: [REPLENISHMENT_ITEMS[0]!, SECOND, REPLENISHMENT_ITEMS[1]!] });
    const user = userEvent.setup();
    await screen.findByRole("table", { name: "Reposição" });
    const link = screen.getByRole("link", { name: /Criar pedido de compra/u });
    const url = new URL(link.getAttribute("href") ?? "", "http://x");
    expect(url.pathname).toBe("/dashboard/compras");
    expect(url.searchParams.get("novo")).toBe("1");
    expect(url.searchParams.get("itens")).toBe(`${PROD_CAFE.id}~24000,${id(14)}~5000`);
    // Tirar um item da seleção tira do pedido.
    await user.click(screen.getByRole("checkbox", { name: /Incluir Filtro de papel/u }));
    const next = new URL(screen.getByRole("link", { name: /Criar pedido de compra/u }).getAttribute("href") ?? "", "http://x");
    expect(next.searchParams.get("itens")).toBe(`${PROD_CAFE.id}~24000`);
  });

  it("FIX-O8 G-20: com mais de uma página, o pedido diz que leva só os itens desta página e cita os das outras", async () => {
    const many = Array.from({ length: 60 }, (_, index) => ({ ...REPLENISHMENT_ITEMS[0]!, productId: id(3_400 + index), productName: `Repor ${index + 1} SINTETICO` }));
    setup({ replenishment: many });
    const user = userEvent.setup();
    await screen.findByRole("table", { name: "Reposição" });
    const link = screen.getByRole("link", { name: /Criar pedido de compra com os 50 itens desta página/u });
    const itens = new URL(link.getAttribute("href") ?? "", "http://x").searchParams.get("itens") ?? "";
    expect(itens.split(",")).toHaveLength(50);
    expect(itens).not.toContain(id(3_450));
    expect(screen.getByText(/Há mais 10 produtos em outras páginas/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Próxima" }));
    const second = await screen.findByRole("link", { name: /Criar pedido de compra com os 10 itens desta página/u });
    const next = new URL(second.getAttribute("href") ?? "", "http://x").searchParams.get("itens") ?? "";
    expect(next.split(",")).toHaveLength(10);
    expect(screen.getByText(/Há mais 50 produtos em outras páginas/u)).toBeInTheDocument();
  });

  it("recorte por depósito vai junto no pedido", async () => {
    setup({}, 1280, { locationId: id(2) });
    await screen.findByRole("table", { name: "Reposição" });
    const url = new URL(screen.getByRole("link", { name: /Criar pedido de compra/u }).getAttribute("href") ?? "", "http://x");
    expect(url.searchParams.get("deposito")).toBe(id(2));
  });

  it("quem não cria pedido de compra não vê o botão", async () => {
    accessState.options = { denyActions: [["purchases", "create"]] };
    setup();
    await screen.findByRole("table", { name: "Reposição" });
    expect(screen.queryByRole("link", { name: /Criar pedido de compra/u })).not.toBeInTheDocument();
  });

  it("nada a comprar: diz isso", async () => {
    setup({ replenishment: [REPLENISHMENT_ITEMS[1]!] });
    await screen.findByRole("table", { name: "Reposição" });
    expect(screen.getByText(/Nenhum produto precisa de compra agora/u)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Criar pedido de compra/u })).not.toBeInTheDocument();
  });

  it("390 px vira cartões", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Reposição" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("table", { name: "Reposição" });
    await expectNoAxeViolations(document.body);
  });
});
