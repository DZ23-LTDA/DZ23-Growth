import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { BomEditor } from "./BomEditor";
import { bomRow, inventoryRoutes, newFake, PROD_CAFE, PROD_LEITE, type FakeInventory } from "./test-fixtures";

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
const onOpenChange = vi.fn();

function setup(partial: Partial<FakeInventory> = {}, base = bomRow(), width = 1280) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<BomEditor open base={base} onOpenChange={onOpenChange} />, "/dashboard/estoque?aba=producao");
}

beforeEach(() => {
  accessState.options = {};
  onOpenChange.mockReset();
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Ficha técnica — nova versão (F5-F3)", () => {
  it("parte da versão vigente e manda a quantidade em texto de máquina (ponto, 4 casas)", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Nova versão da ficha técnica" });
    expect(within(dialog).getByText("Café torrado 500 g")).toBeInTheDocument();
    const qty = within(dialog).getByLabelText(/Quantidade por unidade/u);
    expect(qty).toHaveValue("0,25");
    await user.clear(qty);
    await user.type(qty, "0,3333");
    await user.click(within(dialog).getByRole("button", { name: "Salvar versão" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "POST" && call.path === "/api/inventory/v2/boms")).toBe(true));
    const body = server.calls.find((call) => call.path === "/api/inventory/v2/boms" && call.method === "POST")?.body;
    expect(body).toMatchObject({ productId: PROD_CAFE.id, items: [{ productId: PROD_LEITE.id, quantity: "0.3333" }] });
    expect(String(body?.validFrom)).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    expect(String(body?.idempotencyKey).length).toBeGreaterThanOrEqual(16);
    expect(toasts.success).toHaveBeenCalled();
  });

  it("ficha com ciclo mostra o erro do servidor", async () => {
    setup({ failures: { "POST /boms": apiError(422, "BOM_CYCLE", "A ficha técnica formaria um ciclo: um componente usa o próprio produto. Revise os componentes.") } });
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Nova versão da ficha técnica" });
    await user.click(within(dialog).getByRole("button", { name: "Salvar versão" }));
    expect(await within(dialog).findByText(/formaria um ciclo/u)).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("quantidade com mais de 4 casas é recusada antes de enviar", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Nova versão da ficha técnica" });
    const qty = within(dialog).getByLabelText(/Quantidade por unidade/u);
    await user.clear(qty);
    await user.type(qty, "0,12345");
    await user.click(within(dialog).getByRole("button", { name: "Salvar versão" }));
    expect(await within(dialog).findByText(/até 4 casas/u)).toBeInTheDocument();
    expect(server.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("390 px: o formulário cabe e não usa tabela", async () => {
    setup({}, bomRow(), 390);
    await screen.findByRole("dialog", { name: "Nova versão da ficha técnica" });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("dialog", { name: "Nova versão da ficha técnica" });
    await expectNoAxeViolations(document.body);
  });
});
