import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { TransfersList } from "./TransfersList";
import { id, inventoryRoutes, newFake, transferRow, type FakeInventory } from "./test-fixtures";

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

const CONCLUIDA = transferRow({ id: id(710), status: "concluida", completedAt: "2026-12-13T15:00:00.000Z", completedValueCents: 2_150, createdAt: "2026-12-13T14:00:00.000Z" });

function setup(partial: Partial<FakeInventory> = {}, width = 1280, url = "/dashboard/estoque?aba=transferencias") {
  server = newFake({ transfers: [transferRow(), CONCLUIDA], ...partial });
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<TransfersList />, url);
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Transferências entre depósitos — lista (F5-F2)", () => {
  it("mostra origem → destino, itens e situação; o valor real só na concluída", async () => {
    setup();
    const draft = await screen.findByRole("row", { name: /Rascunho/u });
    expect(within(draft).getByText(/Depósito principal → Loja Centro/u)).toBeInTheDocument();
    expect(within(draft).getByText("1 item")).toBeInTheDocument();
    expect(draft.textContent ?? "").not.toMatch(/R\$/u);
    const done = screen.getByRole("row", { name: /Concluída/u });
    expect(within(done).getByText(/R\$\s*21,50/u)).toBeInTheDocument();
  });

  it("rascunho: Continuar abre a prévia e Cancelar pede o motivo", async () => {
    setup();
    const user = userEvent.setup();
    const draft = await screen.findByRole("row", { name: /Rascunho/u });
    await user.click(within(draft).getByRole("button", { name: /Cancelar rascunho/u }));
    const reason = await screen.findByRole("dialog", { name: "Cancelar este rascunho?" });
    await user.type(within(reason).getByLabelText("Motivo"), "Pedido errado");
    await user.click(within(reason).getByRole("button", { name: "Sim, cancelar" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "POST" && /\/cancel$/u.test(call.path))).toBe(true));
    expect(server.calls.find((call) => /\/cancel$/u.test(call.path))?.body).toMatchObject({ reason: "Pedido errado" });
    expect(toasts.success).toHaveBeenCalled();
  });

  it("Continuar leva à prévia do rascunho", async () => {
    setup();
    const user = userEvent.setup();
    const draft = await screen.findByRole("row", { name: /Rascunho/u });
    await user.click(within(draft).getByRole("button", { name: /Continuar transferência/u }));
    const dialog = await screen.findByRole("dialog", { name: "Nova transferência" });
    expect(await within(dialog).findByText(/Disponível na origem/u)).toBeInTheDocument();
  });

  it("Nova transferência abre o formulário (quem pode criar)", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Rascunho/u });
    await user.click(screen.getByRole("button", { name: "Nova transferência" }));
    expect(await screen.findByRole("dialog", { name: "Nova transferência" })).toBeInTheDocument();
  });

  it("quem só consulta vê a lista e nenhuma ação", async () => {
    accessState.options = { denyActions: [["inventory", "create"], ["inventory", "delete"]] };
    setup();
    await screen.findByRole("row", { name: /Rascunho/u });
    expect(screen.queryByRole("button", { name: "Nova transferência" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Cancelar rascunho/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Continuar transferência/u })).not.toBeInTheDocument();
  });

  it("sem permissão de custo a lista não mostra valor", async () => {
    setup({ costVisible: false });
    await screen.findByRole("row", { name: /Concluída/u });
    expect(document.body.textContent ?? "").not.toMatch(/R\$/u);
  });

  it("filtra pela situação no servidor", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Rascunho/u });
    await user.selectOptions(screen.getByLabelText("Situação"), "concluida");
    await waitFor(() => expect(server.calls.some((call) => call.path === "/api/inventory/v2/transfers" && call.query?.status === "concluida")).toBe(true));
  });

  it("vazio: diz o passo seguinte", async () => {
    setup({ transfers: [] });
    expect(await screen.findByText("Nenhuma transferência")).toBeInTheDocument();
    expect(screen.getByText(/Mova estoque entre depósitos/u)).toBeInTheDocument();
  });

  it("erro: 'Tentar de novo' busca outra vez", async () => {
    setup({ failures: { "GET /transfers": apiError(500, "INTERNAL", "Falha.") } });
    const user = userEvent.setup();
    const retry = await screen.findByRole("button", { name: "Tentar de novo" });
    server.failures = {};
    await user.click(retry);
    expect(await screen.findByRole("row", { name: /Rascunho/u })).toBeInTheDocument();
  });

  it("390 px vira cartões, sem tabela", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Transferências" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("FIX-O7 P-e: ?transferencia=<id> abre o detalhe da transferência concluída, pelo id no servidor", async () => {
    setup({}, 1280, `/dashboard/estoque?aba=transferencias&transferencia=${CONCLUIDA.id}`);
    const panel = await screen.findByRole("dialog", { name: "Transferência" });
    expect(await within(panel).findByText(/Depósito principal → Loja Centro/u)).toBeInTheDocument();
    expect(within(panel).getByText("Concluída")).toBeInTheDocument();
    expect(within(panel).getByText(/Café torrado/u)).toHaveTextContent("5 PCT");
    expect(within(panel).getByText(/Valor real transferido/u)).toHaveTextContent(/R\$\s*21,50/u);
    expect(server.calls.some((call) => call.method === "GET" && call.path === `/api/inventory/v2/transfers/${CONCLUIDA.id}`)).toBe(true);
    await expectNoAxeViolations(document.body);
  });

  it("FIX-O7 P-e: ?transferencia=<id> de um rascunho abre direto a prévia para continuar", async () => {
    setup({}, 1280, `/dashboard/estoque?aba=transferencias&transferencia=${transferRow().id}`);
    const dialog = await screen.findByRole("dialog", { name: "Nova transferência" });
    expect(await within(dialog).findByText(/Disponível na origem/u)).toBeInTheDocument();
  });

  it("FIX-O7 P-e: ?transferencia=<id> que não existe nesta empresa diz isso e a lista continua", async () => {
    setup({}, 1280, `/dashboard/estoque?aba=transferencias&transferencia=${id(799)}`);
    const panel = await screen.findByRole("dialog", { name: "Transferência" });
    expect(await within(panel).findByText(/Não encontrado nesta empresa/u)).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(within(panel).getByRole("button", { name: "Fechar" }));
    expect(await screen.findByRole("row", { name: /Rascunho/u })).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("row", { name: /Rascunho/u });
    await expectNoAxeViolations(document.body);
  });
});
