import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { CountSheet } from "./CountSheet";
import { countRow, id, inventoryRoutes, newFake, PROD_CAFE, PROD_LEITE, type FakeInventory } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
/** FIX-O8 G-18: `searchPending` = a busca enquanto digita ainda não chegou (o leitor físico é mais rápido que ela). */
const lookupState = vi.hoisted(() => ({ searchPending: false }));
vi.mock("@/features/catalog/lookups", async () => (await import("./test-fixtures")).catalogLookupsMock(() => lookupState.searchPending));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const mocked = apiMock(api);
let server: FakeInventory;
const COUNT = countRow();

function setup(partial: Partial<FakeInventory> = {}, width = 1280) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<CountSheet countId={COUNT.id} />, "/dashboard/estoque?aba=inventario");
}

beforeEach(() => {
  accessState.options = {};
  lookupState.searchPending = false;
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Inventário — folha de contagem (F5-F3)", () => {
  it("contagem cega não mostra o saldo do sistema", async () => {
    setup();
    const sheet = await screen.findByRole("list", { name: "Itens para contar" });
    expect(within(sheet).getByText("Café torrado 500 g")).toBeInTheDocument();
    // O retrato (9.876) nunca aparece na contagem cega, nem em texto nem em campo.
    expect(document.body.textContent ?? "").not.toMatch(/9\.876|9,876|9876/u);
    expect(screen.queryByText(/Saldo no sistema/u)).not.toBeInTheDocument();
    for (const input of screen.queryAllByRole("textbox")) expect((input as HTMLInputElement).value).not.toMatch(/9876|9,876/u);
    expect(screen.getByText(/Contagem cega/u)).toBeInTheDocument();
  });

  it("contagem aberta (não cega) mostra o saldo do sistema que o servidor mandou", async () => {
    setup({ counts: [countRow({ blind: false })] });
    const sheet = await screen.findByRole("list", { name: "Itens para contar" });
    expect(within(sheet).getByText(/Saldo no sistema: 9,876 PCT/u)).toBeInTheDocument();
  });

  it("registra o que foi contado (vírgula decimal) e mostra quem já contou cada item", async () => {
    setup();
    const user = userEvent.setup();
    const sheet = await screen.findByRole("list", { name: "Itens para contar" });
    const milk = within(sheet).getByText(/Leite integral/u).closest("li") as HTMLElement;
    expect(within(milk).getByText(/Contado: 11 UN/u)).toBeInTheDocument();
    expect(within(milk).getByText(/Contado por outra pessoa em 15\/12\/2026/u)).toBeInTheDocument();
    await user.type(screen.getByLabelText(/Quantidade contada de Café torrado/u), "8,5");
    await user.click(screen.getByRole("button", { name: "Salvar contagem" }));
    await waitFor(() => expect(server.calls.some((call) => call.path === `/api/inventory/v2/counts/${COUNT.id}/items`)).toBe(true));
    expect(server.calls.find((call) => call.path === `/api/inventory/v2/counts/${COUNT.id}/items`)?.body).toEqual({ items: [{ productId: PROD_CAFE.id, lotId: null, qtyMilli: 8_500 }] });
  });

  it("recontagem é explícita: manda o recountOf da contagem vigente", async () => {
    setup();
    const user = userEvent.setup();
    const sheet = await screen.findByRole("list", { name: "Itens para contar" });
    const milk = within(sheet).getByText(/Leite integral/u).closest("li") as HTMLElement;
    await user.click(within(milk).getByRole("button", { name: /Recontar Leite integral/u }));
    await user.type(screen.getByLabelText(/Quantidade contada de Leite integral/u), "12");
    await user.click(screen.getByRole("button", { name: "Salvar contagem" }));
    await waitFor(() => expect(server.calls.some((call) => call.path === `/api/inventory/v2/counts/${COUNT.id}/items`)).toBe(true));
    expect(server.calls.find((call) => call.path === `/api/inventory/v2/counts/${COUNT.id}/items`)?.body).toEqual({ items: [{ productId: PROD_LEITE.id, lotId: null, qtyMilli: 12_000, recountOf: id(812) }] });
  });

  it("leitor de código: o produto lido vai para o campo dele", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("list", { name: "Itens para contar" });
    await user.type(screen.getByLabelText(/Ler código/u), "café{Enter}");
    expect(screen.getByLabelText(/Quantidade contada de Café torrado/u)).toHaveFocus();
  });

  it("FIX-O8 G-18: leitor rápido (código e Enter antes de a busca chegar) leva ao campo do produto", async () => {
    lookupState.searchPending = true;
    setup();
    await screen.findByRole("list", { name: "Itens para contar" });
    const reader = screen.getByLabelText(/Ler código/u);
    fireEvent.change(reader, { target: { value: "CAFE-500" } });
    fireEvent.keyDown(reader, { key: "Enter" });
    await waitFor(() => expect(screen.getByLabelText(/Quantidade contada de Café torrado/u)).toHaveFocus());
    expect(screen.queryByText(/Nenhum produto com este código/u)).not.toBeInTheDocument();
    expect(reader).toHaveValue("");
  });

  it("FIX-O8 G-18: código que não existe avisa só depois de a busca exata responder", async () => {
    lookupState.searchPending = true;
    setup();
    await screen.findByRole("list", { name: "Itens para contar" });
    const reader = screen.getByLabelText(/Ler código/u);
    fireEvent.change(reader, { target: { value: "7890000000000" } });
    fireEvent.keyDown(reader, { key: "Enter" });
    expect(await screen.findByText(/Nenhum produto com este código ou nome/u)).toBeInTheDocument();
    expect(reader).toHaveValue("7890000000000");
  });

  it("FIX-O8 P-F3-b: produto achado fora da folha com lote novo manda newLot (código e validade)", async () => {
    setup({ counts: [countRow({ lines: [countRow().lines[0]!] })] });
    const user = userEvent.setup();
    await screen.findByRole("list", { name: "Itens para contar" });
    await user.type(screen.getByLabelText(/Ler código/u), "leite{Enter}");
    const qty = await screen.findByLabelText(/Quantidade contada de Leite integral/u);
    await waitFor(() => expect(qty).toHaveFocus());
    await user.type(qty, "3");
    await user.type(screen.getByLabelText("Código do lote novo de Leite integral 1 L"), "L-NOVO-1");
    await user.type(screen.getByLabelText("Validade do lote novo de Leite integral 1 L"), "2027-02-28");
    await user.click(screen.getByRole("button", { name: "Salvar contagem" }));
    await waitFor(() => expect(server.calls.some((call) => call.path === `/api/inventory/v2/counts/${COUNT.id}/items`)).toBe(true));
    expect(server.calls.find((call) => call.path === `/api/inventory/v2/counts/${COUNT.id}/items`)?.body).toEqual({
      items: [{ productId: PROD_LEITE.id, lotId: null, newLot: { code: "L-NOVO-1", expiresOn: "2027-02-28" }, qtyMilli: 3_000 }],
    });
  });

  it("FIX-O8 P-F3-b: validade sem o código do lote novo é recusada antes de enviar", async () => {
    setup({ counts: [countRow({ lines: [countRow().lines[0]!] })] });
    const user = userEvent.setup();
    await screen.findByRole("list", { name: "Itens para contar" });
    await user.type(screen.getByLabelText(/Ler código/u), "leite{Enter}");
    await user.type(await screen.findByLabelText(/Quantidade contada de Leite integral/u), "3");
    await user.type(screen.getByLabelText("Validade do lote novo de Leite integral 1 L"), "2027-02-28");
    await user.click(screen.getByRole("button", { name: "Salvar contagem" }));
    expect(await screen.findByText(/informe o código do lote novo/u)).toBeInTheDocument();
    expect(server.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("item já contado por outra pessoa: mostra a mensagem do servidor", async () => {
    setup({ failures: { "POST /counts/:id/items": apiError(409, "INVENTORY_COUNT_LINE_ALREADY_COUNTED", "Este item já foi contado por outra pessoa. Para contar de novo, registre uma recontagem.") } });
    const user = userEvent.setup();
    await screen.findByRole("list", { name: "Itens para contar" });
    await user.type(screen.getByLabelText(/Quantidade contada de Café torrado/u), "8");
    await user.click(screen.getByRole("button", { name: "Salvar contagem" }));
    expect(await screen.findByText(/já foi contado por outra pessoa/u)).toBeInTheDocument();
  });

  it("Encerrar contagem manda para a revisão", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("list", { name: "Itens para contar" });
    await user.click(screen.getByRole("button", { name: "Encerrar contagem" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "POST" && call.path === `/api/inventory/v2/counts/${COUNT.id}/close`)).toBe(true));
    expect(toasts.success).toHaveBeenCalled();
  });

  it("quem não pode editar só vê a folha, sem campos", async () => {
    accessState.options = { denyActions: [["inventory", "edit"]] };
    setup();
    await screen.findByRole("list", { name: "Itens para contar" });
    expect(screen.queryByRole("button", { name: "Salvar contagem" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Quantidade contada/u)).not.toBeInTheDocument();
  });

  it("390 px: a folha cabe sem tabela", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Itens para contar" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("list", { name: "Itens para contar" });
    await expectNoAxeViolations(document.body);
  });
});
