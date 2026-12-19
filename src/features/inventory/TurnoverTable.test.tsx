import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { inventoryRoutes, newFake, type FakeInventory } from "./test-fixtures";
import { TurnoverTable } from "./TurnoverTable";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/catalog/lookups", async () => (await import("./test-fixtures")).catalogLookupsMock());

const mocked = apiMock(api);
let server: FakeInventory;

function setup(partial: Partial<FakeInventory> = {}, width = 1280) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<TurnoverTable filters={{}} />, "/dashboard/estoque?aba=indicadores");
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
});

describe("Indicadores — giro e cobertura (F5-F3)", () => {
  it("giro e cobertura em dias como o servidor calculou, com a unidade", async () => {
    setup();
    const table = await screen.findByRole("table", { name: "Giro e cobertura" });
    const coffee = within(table).getByRole("row", { name: /Café torrado/u });
    expect(within(coffee).getByText("30 PCT")).toBeInTheDocument();
    expect(within(coffee).getAllByText("2,00").length).toBeGreaterThan(0);
    expect(within(coffee).getAllByText("10,00 dias").length).toBeGreaterThan(0);
    expect(within(coffee).getByText(/R\$\s*120,00/u)).toBeInTheDocument();
    expect(within(table).getByRole("row", { name: /Leite integral/u })).toHaveTextContent("Sem saída no período");
    expect(screen.getByText(/Giro da empresa: 2,00/u)).toBeInTheDocument();
  });

  it("recorte por depósito: giro em valor indisponível, explica o motivo", async () => {
    setup({ wholeCompany: false });
    await screen.findByRole("table", { name: "Giro e cobertura" });
    expect(screen.getByText(/custo é da empresa inteira/u)).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toMatch(/R\$/u);
  });

  it("erro com 'Tentar de novo'", async () => {
    setup({ failures: { "GET /analytics/turnover": apiError(500, "INTERNAL", "Falha.") } });
    expect(await screen.findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("390 px vira cartões", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Giro e cobertura" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("table", { name: "Giro e cobertura" });
    await expectNoAxeViolations(document.body);
  });
});
