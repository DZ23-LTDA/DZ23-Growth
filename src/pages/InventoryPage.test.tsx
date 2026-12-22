import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { inventoryRoutes, newFake, type FakeInventory } from "@/features/inventory/test-fixtures";
import { api } from "@/lib/api";
import { InventoryPage } from "@/pages/InventoryPage";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/catalog/lookups", async () => (await import("@/features/inventory/test-fixtures")).catalogLookupsMock());
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const mocked = apiMock(api);
let server: FakeInventory;

function setup(url = "/dashboard/estoque", width = 1280) {
  server = newFake();
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<InventoryPage />, url);
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Estoque — página (F5-F2)", () => {
  it("título, as oito abas (F2 + F3) e a aba Saldos aberta", async () => {
    setup();
    expect(screen.getByRole("heading", { level: 1, name: "Estoque" })).toBeInTheDocument();
    expect(document.title).toBe("Estoque — DZ23");
    const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent);
    expect(tabs).toEqual(["Saldos", "Movimentos", "Lotes e validade", "Transferências", "Reservas e bloqueios", "Inventário", "Produção", "Indicadores"]);
    expect(screen.getByRole("tab", { name: "Saldos" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("row", { name: /Café torrado/u })).toBeInTheDocument();
  });

  it("troca de aba pelo clique e carrega só a aba aberta", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Café torrado/u });
    expect(server.calls.some((call) => call.path === "/api/inventory/v2/transfers")).toBe(false);
    await user.click(screen.getByRole("tab", { name: "Lotes e validade" }));
    expect(await screen.findByRole("row", { name: /L2026-12/u })).toBeInTheDocument();
  });

  it("?aba=movimentos abre direto no extrato", async () => {
    setup("/dashboard/estoque?aba=movimentos");
    expect(screen.getByRole("tab", { name: "Movimentos" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("row", { name: /Venda/u })).toBeInTheDocument();
  });

  it("?aba desconhecida cai em Saldos", async () => {
    setup("/dashboard/estoque?aba=nao-existe");
    expect(screen.getByRole("tab", { name: "Saldos" })).toHaveAttribute("aria-selected", "true");
    await screen.findByRole("row", { name: /Café torrado/u });
  });

  it("seta para a direita muda de aba pelo teclado", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Café torrado/u });
    // Junção O7: o foco atualiza o grupo de abas (Radix): dentro de act, senão o aviso de act aparece.
    act(() => screen.getByRole("tab", { name: "Saldos" }).focus());
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Movimentos" })).toHaveFocus();
  });

  it("sem permissão de ver o estoque: estado de sem permissão e nenhuma chamada", async () => {
    accessState.options = { deny: ["inventory"] };
    setup();
    expect(await screen.findByText(/Sem permissão/u)).toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(mocked.get).not.toHaveBeenCalled();
  });

  it("vendedor só consulta: sem 'Lançar movimento' no topo", async () => {
    accessState.options = { denyActions: [["inventory", "create"]] };
    setup();
    await screen.findByRole("row", { name: /Café torrado/u });
    expect(screen.queryByRole("button", { name: "Lançar movimento" })).not.toBeInTheDocument();
  });

  it("quem cria vê 'Lançar movimento' no topo", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Café torrado/u });
    await user.click(screen.getByRole("button", { name: "Lançar movimento" }));
    expect(await screen.findByRole("dialog", { name: "Lançar movimento" })).toBeInTheDocument();
  });

  it("390 px: abas e saldos viram cartões", async () => {
    setup("/dashboard/estoque", 390);
    const list = await screen.findByRole("list", { name: "Saldos" });
    expect(within(list).getAllByRole("listitem").length).toBeGreaterThan(0);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("row", { name: /Café torrado/u });
    await expectNoAxeViolations(document.body);
  });
});
