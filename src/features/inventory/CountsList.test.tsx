import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { CountsList } from "./CountsList";
import { COUNT_IN_REVIEW, countRow, id, inventoryRoutes, newFake, PROD_CAFE, PROD_LEITE, type FakeInventory } from "./test-fixtures";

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

function setup(partial: Partial<FakeInventory> = {}, width = 1280, url = "/dashboard/estoque?aba=inventario") {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<CountsList />, url);
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Inventário — lista de contagens (F5-F3)", () => {
  it("mostra depósito, situação e tipo de contagem, sem saldo nem custo", async () => {
    setup();
    const counting = await screen.findByRole("row", { name: /Em contagem/u });
    expect(within(counting).getByText("Depósito principal")).toBeInTheDocument();
    expect(within(counting).getByText(/Cega/u)).toBeInTheDocument();
    expect(screen.getByRole("row", { name: /Em revisão/u })).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toMatch(/9\.876|9,876|R\$/u);
  });

  it("Novo inventário abre o depósito em contagem cega por padrão e manda a chave de envio", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Em contagem/u });
    await user.click(screen.getByRole("button", { name: "Novo inventário" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo inventário" });
    expect(within(dialog).getByRole("checkbox", { name: /Contagem cega/u })).toBeChecked();
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), "Loja Centro");
    await user.click(within(dialog).getByRole("button", { name: "Abrir inventário" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "POST" && call.path === "/api/inventory/v2/counts")).toBe(true));
    const body = server.calls.find((call) => call.method === "POST" && call.path === "/api/inventory/v2/counts")?.body;
    expect(body).toMatchObject({ locationId: id(2), blind: true });
    expect(String(body?.idempotencyKey).length).toBeGreaterThanOrEqual(16);
    expect(await screen.findByRole("dialog", { name: /Inventário/u })).toBeInTheDocument();
  });

  it("FIX-O8 P-F3-b: inventário só dos produtos escolhidos manda productIds e a folha traz só eles", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Em contagem/u });
    await user.click(screen.getByRole("button", { name: "Novo inventário" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo inventário" });
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), "Loja Centro");
    await user.click(within(dialog).getByRole("checkbox", { name: /Contar só alguns produtos/u }));
    await user.type(within(dialog).getByLabelText("Acrescentar produto"), "café");
    await user.click(await within(dialog).findByRole("button", { name: /Café torrado/u }));
    await user.type(within(dialog).getByLabelText("Acrescentar produto"), "leite");
    await user.click(await within(dialog).findByRole("button", { name: /Leite integral/u }));
    const chosen = within(dialog).getByRole("list", { name: "Produtos deste inventário" });
    expect(within(chosen).getAllByRole("listitem")).toHaveLength(2);
    await user.click(within(dialog).getByRole("button", { name: "Abrir inventário" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "POST" && call.path === "/api/inventory/v2/counts")).toBe(true));
    const body = server.calls.find((call) => call.method === "POST" && call.path === "/api/inventory/v2/counts")?.body;
    expect(body).toMatchObject({ locationId: id(2), blind: true, productIds: [PROD_CAFE.id, PROD_LEITE.id] });
    const sheet = await screen.findByRole("list", { name: "Itens para contar" });
    expect(within(sheet).getAllByRole("listitem")).toHaveLength(2);
  });

  it("FIX-O8 P-F3-b: escolher 'só alguns produtos' sem produto nenhum não abre o inventário", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Em contagem/u });
    await user.click(screen.getByRole("button", { name: "Novo inventário" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo inventário" });
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), "Loja Centro");
    await user.click(within(dialog).getByRole("checkbox", { name: /Contar só alguns produtos/u }));
    await user.click(within(dialog).getByRole("button", { name: "Abrir inventário" }));
    expect(await within(dialog).findByText(/Escolha ao menos um produto/u)).toBeInTheDocument();
    expect(server.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("FIX-O8 P-F3-b: produto escolhido pode sair da lista antes de abrir", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Em contagem/u });
    await user.click(screen.getByRole("button", { name: "Novo inventário" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo inventário" });
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), "Loja Centro");
    await user.click(within(dialog).getByRole("checkbox", { name: /Contar só alguns produtos/u }));
    await user.type(within(dialog).getByLabelText("Acrescentar produto"), "café");
    await user.click(await within(dialog).findByRole("button", { name: /Café torrado/u }));
    await user.type(within(dialog).getByLabelText("Acrescentar produto"), "leite");
    await user.click(await within(dialog).findByRole("button", { name: /Leite integral/u }));
    await user.click(within(dialog).getByRole("button", { name: /Tirar Café torrado/u }));
    await user.click(within(dialog).getByRole("button", { name: "Abrir inventário" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "POST" && call.path === "/api/inventory/v2/counts")).toBe(true));
    expect(server.calls.find((call) => call.method === "POST" && call.path === "/api/inventory/v2/counts")?.body).toMatchObject({ productIds: [PROD_LEITE.id] });
  });

  it("depósito ocupado: mostra a mensagem do servidor com a próxima ação", async () => {
    setup({ failures: { "POST /counts": apiError(409, "INVENTORY_COUNT_LOCATION_BUSY", "Este depósito já tem um inventário em andamento. Termine ou cancele o aberto.") } });
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Em contagem/u });
    await user.click(screen.getByRole("button", { name: "Novo inventário" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo inventário" });
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), "Depósito principal");
    await user.click(within(dialog).getByRole("button", { name: "Abrir inventário" }));
    expect(await within(dialog).findByText(/já tem um inventário em andamento/u)).toBeInTheDocument();
  });

  it("o link do extrato ?contagem=<id> abre a contagem pelo id no servidor", async () => {
    setup({}, 1280, `/dashboard/estoque?aba=inventario&contagem=${countRow().id}`);
    const panel = await screen.findByRole("dialog", { name: /Inventário/u });
    expect(await within(panel).findByText("Café torrado 500 g")).toBeInTheDocument();
    expect(server.calls.some((call) => call.method === "GET" && call.path === `/api/inventory/v2/counts/${countRow().id}`)).toBe(true);
  });

  it("?contagem=<id> de outra empresa: diz que não encontrou e a lista continua", async () => {
    setup({}, 1280, `/dashboard/estoque?aba=inventario&contagem=${id(899)}`);
    const panel = await screen.findByRole("dialog", { name: /Inventário/u });
    expect(await within(panel).findByText(/Não encontrado nesta empresa/u)).toBeInTheDocument();
  });

  it("quem cancela: Cancelar pede o motivo e o servidor recebe", async () => {
    setup();
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Em revisão/u });
    await user.click(within(row).getByRole("button", { name: /Cancelar inventário/u }));
    const reason = await screen.findByRole("dialog", { name: "Cancelar este inventário?" });
    await user.type(within(reason).getByLabelText("Motivo"), "Aberto por engano");
    await user.click(within(reason).getByRole("button", { name: "Sim, cancelar" }));
    await waitFor(() => expect(server.calls.find((call) => call.path === `/api/inventory/v2/counts/${COUNT_IN_REVIEW.id}/cancel`)?.body).toMatchObject({ reason: "Aberto por engano" }));
  });

  it("quem só consulta não vê Novo inventário nem Cancelar", async () => {
    accessState.options = { denyActions: [["inventory", "edit"], ["inventory", "delete"]] };
    setup();
    await screen.findByRole("row", { name: /Em contagem/u });
    expect(screen.queryByRole("button", { name: "Novo inventário" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Cancelar inventário/u })).not.toBeInTheDocument();
  });

  it("vazio: diz o passo seguinte", async () => {
    setup({ counts: [] });
    expect(await screen.findByText("Nenhum inventário")).toBeInTheDocument();
    expect(screen.getByText(/Conte o que há no depósito/u)).toBeInTheDocument();
  });

  it("erro: 'Tentar de novo' busca outra vez", async () => {
    setup({ failures: { "GET /counts": apiError(500, "INTERNAL", "Falha.") } });
    const user = userEvent.setup();
    const retry = await screen.findByRole("button", { name: "Tentar de novo" });
    server.failures = {};
    await user.click(retry);
    expect(await screen.findByRole("row", { name: /Em contagem/u })).toBeInTheDocument();
  });

  it("sem permissão (403): estado de sem permissão", async () => {
    setup({ failures: { "GET /counts": apiError(403, "ACCESS_ACTION_DENIED", "Sem permissão.") } });
    expect(await screen.findByText(/Sem permissão/u)).toBeInTheDocument();
  });

  it("390 px vira cartões, sem tabela", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Inventários" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("row", { name: /Em contagem/u });
    await expectNoAxeViolations(document.body);
  });
});
