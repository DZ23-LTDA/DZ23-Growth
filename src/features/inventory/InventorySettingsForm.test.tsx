import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { InventorySettingsForm } from "./InventorySettingsForm";
import { inventoryPut, inventoryRoutes, newFake, type FakeInventory } from "./test-fixtures";

/**
 * FIX-O7 P-e — Configurações › Estoque: "reservar no pedido de venda" e "dias de alerta de validade", lidos e gravados pelo
 * servidor (`GET/PUT /api/inventory/v2/settings`, contrato do Lote A). A tela só mostra e manda o que a pessoa escolheu, com a
 * versão que leu; quem decide quem grava é o servidor (`inventory.edit`, empresa inteira).
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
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
  const put = inventoryPut(server);
  vi.mocked(api.put).mockImplementation(async (path: string, body?: unknown) => put(path, body));
  setViewport(width);
  return renderWithClient(<InventorySettingsForm />);
}

const puts = () => server.calls.filter((call) => call.method === "PUT");
const gets = () => server.calls.filter((call) => call.method === "GET" && call.path === "/api/inventory/v2/settings");

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  vi.mocked(api.put).mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Configurações do estoque — reservar no pedido e alerta de validade (FIX-O7 P-e)", () => {
  it("mostra os valores que o servidor guardou", async () => {
    setup({ settings: { reserveOnSalesOrder: true, expiryAlertDays: 15, version: 3 } });
    expect(await screen.findByRole("checkbox", { name: /Reservar o estoque no pedido de venda/u })).toBeChecked();
    expect(screen.getByLabelText("Dias de alerta de validade")).toHaveValue("15");
  });

  it("salvar manda as escolhas com a versão lida e mostra o que o servidor gravou", async () => {
    setup({ settings: { reserveOnSalesOrder: false, expiryAlertDays: 30, version: 2 } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("checkbox", { name: /Reservar o estoque no pedido de venda/u }));
    const days = screen.getByLabelText("Dias de alerta de validade");
    await user.clear(days);
    await user.type(days, "20");
    await user.click(screen.getByRole("button", { name: "Salvar configurações" }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.body).toEqual({ reserveOnSalesOrder: true, expiryAlertDays: 20, expectedVersion: 2 });
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Configurações do estoque salvas."));
    expect(server.settings.version).toBe(3);
    expect(screen.getByLabelText("Dias de alerta de validade")).toHaveValue("20");
  });

  it("alguém mudou antes (409): explica, recarrega os valores atuais e não grava por cima", async () => {
    setup({ settings: { reserveOnSalesOrder: false, expiryAlertDays: 30, version: 2 } });
    const user = userEvent.setup();
    const days = await screen.findByLabelText("Dias de alerta de validade");
    // Outra pessoa salvou depois que esta tela abriu.
    server.settings = { reserveOnSalesOrder: true, expiryAlertDays: 45, version: 3 };
    await user.clear(days);
    await user.type(days, "10");
    await user.click(screen.getByRole("button", { name: "Salvar configurações" }));
    expect(await screen.findByText(/As configurações mudaram depois que você abriu a tela/u)).toBeInTheDocument();
    await waitFor(() => expect(gets().length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.getByLabelText("Dias de alerta de validade")).toHaveValue("45"));
    expect(screen.getByRole("checkbox", { name: /Reservar o estoque no pedido de venda/u })).toBeChecked();
    expect(server.settings).toEqual({ reserveOnSalesOrder: true, expiryAlertDays: 45, version: 3 });
  });

  it("dias fora do formato não vão ao servidor", async () => {
    setup();
    const user = userEvent.setup();
    const days = await screen.findByLabelText("Dias de alerta de validade");
    await user.clear(days);
    await user.type(days, "7,5");
    await user.click(screen.getByRole("button", { name: "Salvar configurações" }));
    expect(await screen.findByText(/número inteiro de dias/u)).toBeInTheDocument();
    expect(puts()).toHaveLength(0);
  });

  it("'só os seus' (403 ACCESS_OWN_ONLY do servidor): mostra a mensagem do servidor", async () => {
    setup({ failures: { "PUT /settings": apiError(403, "ACCESS_OWN_ONLY", "Configurações do estoque valem para a empresa inteira: o seu perfil só vê os próprios registros.") } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("checkbox", { name: /Reservar o estoque no pedido de venda/u }));
    await user.click(screen.getByRole("button", { name: "Salvar configurações" }));
    expect(await screen.findByText(/valem para a empresa inteira/u)).toBeInTheDocument();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("quem não edita o estoque vê os valores, sem poder mudar nem salvar", async () => {
    accessState.options = { denyActions: [["inventory", "edit"]] };
    setup();
    expect(await screen.findByRole("checkbox", { name: /Reservar o estoque no pedido de venda/u })).toBeDisabled();
    expect(screen.getByLabelText("Dias de alerta de validade")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Salvar configurações" })).not.toBeInTheDocument();
    expect(screen.getByText(/Só quem edita o estoque muda estas opções/u)).toBeInTheDocument();
  });

  it("carregando: mostra o estado de carregamento", () => {
    server = newFake();
    mocked.get.mockImplementation(() => new Promise(() => undefined));
    setViewport(1280);
    renderWithClient(<InventorySettingsForm />);
    expect(screen.getByText("Carregando as configurações do estoque…")).toBeInTheDocument();
  });

  it("erro: 'Tentar de novo' busca outra vez", async () => {
    setup({ failures: { "GET /settings": apiError(500, "INTERNAL", "Falha.") } });
    const user = userEvent.setup();
    const retry = await screen.findByRole("button", { name: "Tentar de novo" });
    server.failures = {};
    await user.click(retry);
    expect(await screen.findByLabelText("Dias de alerta de validade")).toHaveValue("30");
  });

  it("sem permissão do servidor (403): mostra o estado de sem permissão", async () => {
    setup({ failures: { "GET /settings": apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso.") } });
    expect(await screen.findByText(/Sem permissão/u)).toBeInTheDocument();
  });

  it("390 px e acessibilidade (axe)", async () => {
    const { container } = setup({}, 390);
    await screen.findByLabelText("Dias de alerta de validade");
    expect(within(container).queryByRole("table")).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});
