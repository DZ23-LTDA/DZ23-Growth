import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { IndicatorsTab } from "./IndicatorsTab";
import type { AbcItem, ReplenishmentItem, TurnoverItem } from "./api";
import { id, inventoryRoutes, newFake, REPLENISHMENT_ITEMS, TURNOVER_ITEMS, type FakeInventory } from "./test-fixtures";

/** Muitos produtos (SINTETICO) para ter mais de uma página de 50. */
const manyAbc = (n: number): AbcItem[] => Array.from({ length: n }, (_, index) => ({
  rank: index + 1, productId: id(3_000 + index), productName: `Produto ${index + 1} SINTETICO`, cls: "C", sharePpm: 10_000,
  cumulativePpm: (index + 1) * 10_000, consumedQtyMilli: 1_000, consumedValueCents: 100, noMovement: false,
}));
const manyTurnover = (n: number): TurnoverItem[] => Array.from({ length: n }, (_, index) => ({ ...TURNOVER_ITEMS[1]!, productId: id(3_200 + index), productName: `Giro ${index + 1} SINTETICO` }));
const manyReplenishment = (n: number): ReplenishmentItem[] => Array.from({ length: n }, (_, index) => ({ ...REPLENISHMENT_ITEMS[0]!, productId: id(3_400 + index), productName: `Repor ${index + 1} SINTETICO` }));

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/catalog/lookups", async () => (await import("./test-fixtures")).catalogLookupsMock());
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const mocked = apiMock(api);
let server: FakeInventory;

function setup(partial: Partial<FakeInventory> = {}, width = 1280) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<IndicatorsTab />, "/dashboard/estoque?aba=indicadores");
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Indicadores — curva ABC (F5-F3)", () => {
  it("ABC tem tabela acessível com os mesmos números do gráfico", async () => {
    setup();
    const table = await screen.findByRole("table", { name: "Curva ABC" });
    const coffee = within(table).getByRole("row", { name: /Café torrado/u });
    expect(within(coffee).getByText("A")).toBeInTheDocument();
    // Participação e acumulado do primeiro da curva são o mesmo número (75,0%).
    expect(within(coffee).getAllByText("75,0%")).toHaveLength(2);
    expect(within(coffee).getByText(/R\$\s*120,00/u)).toBeInTheDocument();
    expect(within(table).getByRole("row", { name: /Leite integral/u })).toHaveTextContent("95,0%");
    const chart = screen.getByRole("img", { name: /Curva ABC/u });
    // O gráfico aponta para o bloco que contém a tabela com os mesmos números.
    const described = document.getElementById(chart.getAttribute("aria-describedby") ?? "");
    expect(described?.contains(table)).toBe(true);
    expect(screen.getByRole("list", { name: "Legenda da curva ABC" })).toHaveTextContent(/Participação.*Acumulado/u);
  });

  it("resumo por classe e o período do servidor", async () => {
    setup();
    await screen.findByRole("table", { name: "Curva ABC" });
    expect(screen.getByText(/Classe A: 1 produto/u)).toBeInTheDocument();
    expect(screen.getAllByText(/16\/11\/2026 a 15\/12\/2026/u).length).toBeGreaterThan(0);
  });

  it("sem permissão de custo: a curva é por quantidade, sem R$", async () => {
    setup({ costVisible: false });
    await screen.findByRole("table", { name: "Curva ABC" });
    expect(screen.getByText(/por quantidade/u)).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toMatch(/R\$/u);
  });

  it("filtra por depósito no servidor (as três consultas)", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("table", { name: "Curva ABC" });
    await user.selectOptions(screen.getByLabelText("Depósito"), "Loja Centro");
    await waitFor(() => {
      for (const kind of ["abc", "turnover", "replenishment"]) {
        expect(server.calls.some((call) => call.path === `/api/inventory/v2/analytics/${kind}` && call.query?.locationId === id(2))).toBe(true);
      }
    });
  });

  it("período impossível: mostra a mensagem do servidor", async () => {
    setup({ failures: { "GET /analytics/abc": apiError(422, "INVENTORY_ANALYTICS_PERIOD_INVALID", "Período fora das regras: o início precisa ser antes do fim.") } });
    expect(await screen.findByText(/Período fora das regras/u)).toBeInTheDocument();
  });

  it("FIX-O8 G-19: trocar o recorte volta os três blocos à página 1", async () => {
    setup({ abc: manyAbc(60), turnover: manyTurnover(60), replenishment: manyReplenishment(60) });
    const user = userEvent.setup();
    await screen.findByRole("table", { name: "Curva ABC" });
    await screen.findByRole("table", { name: "Giro e cobertura" });
    await screen.findByRole("table", { name: "Reposição" });
    for (const name of ["Curva ABC", "Giro e cobertura", "Reposição"]) {
      const region = screen.getByRole("region", { name });
      await user.click(within(region).getByRole("button", { name: "Próxima" }));
      await within(region).findByText("Página 2 de 2");
    }
    await user.selectOptions(screen.getByLabelText("Depósito"), "Loja Centro");
    await waitFor(() => {
      for (const kind of ["abc", "turnover", "replenishment"]) {
        const calls = server.calls.filter((call) => call.path === `/api/inventory/v2/analytics/${kind}` && call.query?.locationId === id(2));
        expect(calls.length, kind).toBeGreaterThan(0);
        expect(calls.every((call) => call.query?.page === 1), kind).toBe(true);
      }
    });
  });

  it("FIX-O8 G-19: página que ficou vazia mantém o paginador (não diz 'Sem consumo no período')", async () => {
    setup({ abc: manyAbc(120) });
    const user = userEvent.setup();
    const region = await screen.findByRole("region", { name: "Curva ABC" });
    await within(region).findByRole("table", { name: "Curva ABC" });
    await user.click(within(region).getByRole("button", { name: "Próxima" }));
    await within(region).findByText("Página 2 de 3");
    server.abc = manyAbc(60);
    await user.click(within(region).getByRole("button", { name: "Próxima" }));
    expect(await within(region).findByText(/Nada nesta página/u)).toBeInTheDocument();
    expect(within(region).queryByText("Sem consumo no período")).not.toBeInTheDocument();
    await user.click(within(region).getByRole("button", { name: "Anterior" }));
    expect(await within(region).findByRole("table", { name: "Curva ABC" })).toBeInTheDocument();
  });

  it("FIX-O8 G-21: o resumo falado diz a posição do primeiro desta página", async () => {
    setup({ abc: manyAbc(60) });
    const user = userEvent.setup();
    const region = await screen.findByRole("region", { name: "Curva ABC" });
    expect(await within(region).findByRole("img", { name: /primeiro desta página é Produto 1 SINTETICO \(posição 1\)/u })).toBeInTheDocument();
    await user.click(within(region).getByRole("button", { name: "Próxima" }));
    expect(await within(region).findByRole("img", { name: /primeiro desta página é Produto 51 SINTETICO \(posição 51\)/u })).toBeInTheDocument();
  });

  it("vazio: sem consumo no período diz o que fazer", async () => {
    setup({ abc: [] });
    expect(await screen.findByText("Sem consumo no período")).toBeInTheDocument();
  });

  it("390 px: tabelas viram cartões e o gráfico cabe", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Curva ABC" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: /Curva ABC/u })).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("table", { name: "Curva ABC" });
    await screen.findByRole("table", { name: "Giro e cobertura" });
    await screen.findByRole("table", { name: "Reposição" });
    await expectNoAxeViolations(document.body);
  });
});
