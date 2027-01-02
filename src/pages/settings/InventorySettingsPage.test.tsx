import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { inventoryRoutes, newFake } from "@/features/inventory/test-fixtures";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";

import { InventorySettingsPage } from "./InventorySettingsPage";

/**
 * F5-F2 (junção da onda 7) — Configurações › Estoque: a página monta o cabeçalho e os depósitos da F2 atrás do acesso
 * `inventory.view` (o mesmo da rota). A entrada no menu de Configurações e a rota estão em src/app/f5-juncao-o7.test.tsx.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const title = vi.hoisted(() => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/usePageTitle", () => title);
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

const mocked = apiMock(api);

beforeEach(() => {
  accessState.options = {};
  title.usePageTitle.mockReset();
  for (const fn of Object.values(mocked)) fn.mockReset();
  routeApi(mocked, inventoryRoutes(newFake()));
  setViewport(1280);
});

describe("Configurações › Estoque (F5-F2, junção da onda 7)", () => {
  it("mostra o título da página e os depósitos da empresa", async () => {
    const { container } = renderWithClient(<InventorySettingsPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Configurações do estoque" })).toBeInTheDocument();
    expect(title.usePageTitle).toHaveBeenCalledWith("Configurações › Estoque");
    expect(await screen.findByRole("row", { name: /Depósito principal/u })).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("FIX-O7 P-e: mostra 'reservar no pedido de venda' e 'dias de alerta de validade' do servidor", async () => {
    routeApi(mocked, inventoryRoutes(newFake({ settings: { reserveOnSalesOrder: true, expiryAlertDays: 10, version: 1 } })));
    const { container } = renderWithClient(<InventorySettingsPage />);
    expect(await screen.findByRole("checkbox", { name: /Reservar o estoque no pedido de venda/u })).toBeChecked();
    expect(screen.getByLabelText("Dias de alerta de validade")).toHaveValue("10");
    expect(await screen.findByRole("row", { name: /Depósito principal/u })).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("PEND-278: a lista de vendas sem baixa só aparece para quem aprova o estoque", async () => {
    const { unmount } = renderWithClient(<InventorySettingsPage />);
    expect(await screen.findByRole("heading", { name: "Vendas sem baixa de estoque" })).toBeInTheDocument();
    unmount();
    accessState.options = { denyActions: [["inventory", "approve"]] };
    renderWithClient(<InventorySettingsPage />);
    expect(await screen.findByRole("row", { name: /Depósito principal/u })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Vendas sem baixa de estoque" })).toBeNull();
  });

  it("sem inventory.view: pede acesso e não lê os depósitos", async () => {
    accessState.options = { deny: ["inventory"] };
    renderWithClient(<InventorySettingsPage />);
    expect(await screen.findByText(/Peça acesso a quem administra a empresa/u)).toBeInTheDocument();
    expect(screen.queryByRole("row", { name: /Depósito principal/u })).toBeNull();
    expect(mocked.get).not.toHaveBeenCalled();
  });
});
