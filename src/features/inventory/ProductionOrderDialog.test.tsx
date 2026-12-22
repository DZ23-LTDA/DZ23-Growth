import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { ProductionTab } from "./ProductionTab";
import { HASH, id, inventoryRoutes, NEW_HASH, newFake, PRODUCTION_DONE, productionRow, PROD_CAFE, PROD_LEITE, type FakeInventory } from "./test-fixtures";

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
const DRAFT = productionRow();

function setup(partial: Partial<FakeInventory> = {}, width = 1280, url = "/dashboard/estoque?aba=producao") {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<ProductionTab />, url);
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Produção — ordens e fichas técnicas (F5-F3)", () => {
  it("lista ordens (com o custo real da concluída) e as fichas técnicas por versão", async () => {
    setup();
    const done = await screen.findByRole("row", { name: /Concluída/u });
    expect(within(done).getByText(/R\$\s*33,00/u)).toBeInTheDocument();
    const draft = screen.getByRole("row", { name: /Rascunho/u });
    expect(draft.textContent ?? "").not.toMatch(/R\$/u);
    const bom = await screen.findByRole("row", { name: /Versão 1/u });
    expect(within(bom).getByText(/Desde 01\/12\/2026/u)).toBeInTheDocument();
  });

  it("nova ordem → prévia com disponível e custo ESTIMADO → conclusão com o custo REAL do servidor", async () => {
    setup({ estimatedCents: 2_000, realCents: 2_150 });
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Rascunho/u });
    await user.click(screen.getByRole("button", { name: "Nova ordem de produção" }));
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    await user.type(within(dialog).getByLabelText("Produto"), "café");
    await user.click(await within(dialog).findByRole("button", { name: /Café torrado/u }));
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), "Depósito principal");
    await user.type(within(dialog).getByLabelText("Quantidade a produzir"), "4");
    await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "POST" && call.path === "/api/inventory/v2/production-orders")).toBe(true));
    expect(server.calls.find((call) => call.method === "POST" && call.path === "/api/inventory/v2/production-orders")?.body).toMatchObject({ qtyMilli: 4_000, locationId: id(1) });
    const component = await within(dialog).findByRole("listitem", { name: /Leite integral/u });
    expect(within(component).getByText(/Consome: 1 UN/u)).toBeInTheDocument();
    expect(within(component).getByText(/Disponível: 12 UN/u)).toBeInTheDocument();
    expect(within(dialog).getByTestId("custo-estimado")).toHaveTextContent(/R\$\s*20,00.*estimad/u);
    await user.type(within(dialog).getByLabelText(/Custo adicional/u), "5,00");
    await waitFor(() => expect(server.calls.some((call) => call.path.endsWith("/preview") && call.query?.extraCostCents === 500)).toBe(true));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Concluir produção" })).toBeEnabled());
    await user.click(within(dialog).getByRole("button", { name: "Concluir produção" }));
    await waitFor(() => expect(server.calls.some((call) => call.path.endsWith("/complete"))).toBe(true));
    expect(server.calls.find((call) => call.path.endsWith("/complete"))?.body).toMatchObject({ previewHash: HASH, extraCostCents: 500 });
    const real = await within(dialog).findByTestId("custo-real");
    expect(real).toHaveTextContent(/R\$\s*26,50/u);
    expect(real).not.toHaveTextContent(/estimad/u);
  });

  it("componente sem saldo bloqueia a conclusão e diz o que fazer", async () => {
    setup({ available: { [PROD_LEITE.id]: 0 } }, 1280, `/dashboard/estoque?aba=producao&ordem=${DRAFT.id}`);
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    expect(await within(dialog).findByText(/Sem saldo suficiente/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Concluir produção" })).toBeDisabled();
  });

  it("sem ficha vigente: mostra a mensagem do servidor", async () => {
    setup({ failures: { "POST /production-orders": apiError(409, "PRODUCTION_BOM_MISSING", "O produto não tem ficha técnica vigente hoje. Cadastre a ficha técnica antes de produzir.") } });
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Rascunho/u });
    await user.click(screen.getByRole("button", { name: "Nova ordem de produção" }));
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    await user.type(within(dialog).getByLabelText("Produto"), "café");
    await user.click(await within(dialog).findByRole("button", { name: /Café torrado/u }));
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), "Depósito principal");
    await user.type(within(dialog).getByLabelText("Quantidade a produzir"), "2");
    await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));
    expect(await within(dialog).findByText(/não tem ficha técnica vigente/u)).toBeInTheDocument();
  });

  it("o link do extrato ?ordem=<id> abre a ordem concluída pelo id, com o custo real", async () => {
    setup({}, 1280, `/dashboard/estoque?aba=producao&ordem=${PRODUCTION_DONE.id}`);
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    expect(await within(dialog).findByText(/Concluída/u)).toBeInTheDocument();
    expect(within(dialog).getByTestId("custo-real")).toHaveTextContent(/R\$\s*33,00/u);
    expect(server.calls.some((call) => call.method === "GET" && call.path === `/api/inventory/v2/production-orders/${PRODUCTION_DONE.id}`)).toBe(true);
  });

  it("?ordem=<id> que não existe nesta empresa diz isso", async () => {
    setup({}, 1280, `/dashboard/estoque?aba=producao&ordem=${id(869)}`);
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    expect(await within(dialog).findByText(/Não encontrado nesta empresa/u)).toBeInTheDocument();
  });

  it("sem permissão de custo: nenhum valor em reais", async () => {
    setup({ costVisible: false }, 1280, `/dashboard/estoque?aba=producao&ordem=${DRAFT.id}`);
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    await within(dialog).findByRole("listitem", { name: /Leite integral/u });
    expect(document.body.textContent ?? "").not.toMatch(/R\$/u);
    expect(within(dialog).queryByLabelText(/Custo adicional/u)).not.toBeInTheDocument();
  });

  it("quem só consulta não vê Nova ordem nem Nova ficha", async () => {
    accessState.options = { denyActions: [["inventory", "create"], ["inventory", "edit"], ["inventory", "delete"]] };
    setup();
    await screen.findByRole("row", { name: /Rascunho/u });
    expect(screen.queryByRole("button", { name: "Nova ordem de produção" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Nova ficha técnica" })).not.toBeInTheDocument();
  });

  it("FIX-O8 G-22: quem só consulta abre o rascunho e não vê Concluir produção nem o custo adicional", async () => {
    accessState.options = { denyActions: [["inventory", "create"], ["inventory", "edit"], ["inventory", "delete"], ["inventory", "approve"]] };
    setup({}, 1280, `/dashboard/estoque?aba=producao&ordem=${DRAFT.id}`);
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    await within(dialog).findByRole("listitem", { name: /Leite integral/u });
    expect(within(dialog).getByText(/Aguardando quem produz/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Concluir produção" })).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/Custo adicional/u)).not.toBeInTheDocument();
    // A prévia é "estoque: criar" no servidor: para quem só consulta ela nem é pedida (seria 403).
    expect(server.calls.some((call) => call.path.endsWith("/preview"))).toBe(false);
  });

  it("FIX-O8 P-F3-c: estorno da produção concluída com a prévia do servidor, motivo, previewHash e chave", async () => {
    setup({}, 1280, `/dashboard/estoque?aba=producao&ordem=${PRODUCTION_DONE.id}`);
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    await user.click(await within(dialog).findByRole("button", { name: "Estornar produção" }));
    const preview = await within(dialog).findByRole("list", { name: "O que o estorno desfaz" });
    const output = within(preview).getByRole("listitem", { name: /Café torrado/u });
    expect(output).toHaveTextContent(/Sai do estoque: 4 PCT/u);
    expect(output).toHaveTextContent(/R\$\s*33,00/u);
    const component = within(preview).getByRole("listitem", { name: /Leite integral/u });
    expect(component).toHaveTextContent(/Volta ao estoque: 1 UN/u);
    expect(component).toHaveTextContent(/R\$\s*28,00/u);
    const confirm = within(dialog).getByRole("button", { name: "Confirmar estorno" });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Motivo do estorno"), "Produzido com a ficha errada");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar estorno" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "POST" && call.path.endsWith("/reverse"))).toBe(true));
    const call = server.calls.find((item) => item.method === "POST" && item.path.endsWith("/reverse"));
    expect(call?.path).toBe(`/api/inventory/v2/production-orders/${PRODUCTION_DONE.id}/reverse`);
    expect(call?.body).toEqual({ idempotencyKey: expect.any(String), previewHash: HASH, reason: "Produzido com a ficha errada" });
    expect(String(call?.body?.idempotencyKey).length).toBeGreaterThanOrEqual(16);
    expect(await within(dialog).findByText("Estornada")).toBeInTheDocument();
    expect(within(dialog).getByText(/Motivo do estorno: Produzido com a ficha errada/u)).toBeInTheDocument();
    expect(toasts.success).toHaveBeenCalled();
  });

  it("FIX-O8 P-F3-c: prévia do estorno vencida (409) refaz a prévia e não estorna", async () => {
    setup({}, 1280, `/dashboard/estoque?aba=producao&ordem=${PRODUCTION_DONE.id}`);
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    await user.click(await within(dialog).findByRole("button", { name: "Estornar produção" }));
    await within(dialog).findByRole("list", { name: "O que o estorno desfaz" });
    server.hash = NEW_HASH;
    await user.type(within(dialog).getByLabelText("Motivo do estorno"), "Erro de lançamento");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar estorno" }));
    expect(await within(dialog).findByText(/mudou depois da prévia/u)).toBeInTheDocument();
    await waitFor(() => expect(server.calls.filter((call) => call.path.endsWith("/reverse-preview")).length).toBeGreaterThanOrEqual(2));
    expect(server.productionOrders.find((order) => order.id === PRODUCTION_DONE.id)?.status).toBe("concluida");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Confirmar estorno" })).toBeEnabled());
    await user.click(within(dialog).getByRole("button", { name: "Confirmar estorno" }));
    await waitFor(() => expect(server.productionOrders.find((order) => order.id === PRODUCTION_DONE.id)?.status).toBe("estornada"));
    const posts = server.calls.filter((call) => call.method === "POST" && call.path.endsWith("/reverse"));
    expect(posts.at(-1)?.body?.previewHash).toBe(NEW_HASH);
  });

  it("FIX-O8 P-F3-c: o produto pronto já saiu do estoque: o estorno fica bloqueado e diz por quê", async () => {
    setup({ available: { [PROD_CAFE.id]: 1_000, [PROD_LEITE.id]: 12_000 } }, 1280, `/dashboard/estoque?aba=producao&ordem=${PRODUCTION_DONE.id}`);
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    await user.click(await within(dialog).findByRole("button", { name: "Estornar produção" }));
    expect(await within(dialog).findByText(/não há o bastante do produto pronto/u)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText("Motivo do estorno"), "Erro");
    expect(within(dialog).getByRole("button", { name: "Confirmar estorno" })).toBeDisabled();
  });

  it("FIX-O8 P-F3-c: sem permissão de custo, a prévia do estorno não mostra R$", async () => {
    setup({ costVisible: false }, 1280, `/dashboard/estoque?aba=producao&ordem=${PRODUCTION_DONE.id}`);
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    await user.click(await within(dialog).findByRole("button", { name: "Estornar produção" }));
    await within(dialog).findByRole("list", { name: "O que o estorno desfaz" });
    expect(document.body.textContent ?? "").not.toMatch(/R\$/u);
  });

  it("FIX-O8 P-F3-c: só quem aprova vê Estornar produção (e só na concluída)", async () => {
    accessState.options = { denyActions: [["inventory", "approve"]] };
    setup({}, 1280, `/dashboard/estoque?aba=producao&ordem=${PRODUCTION_DONE.id}`);
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    expect(await within(dialog).findByText(/Concluída/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Estornar produção" })).not.toBeInTheDocument();
    expect(server.calls.some((call) => call.path.endsWith("/reverse-preview"))).toBe(false);
  });

  it("vazio: diz o passo seguinte", async () => {
    setup({ productionOrders: [], boms: [] });
    expect(await screen.findByText("Nenhuma ordem de produção")).toBeInTheDocument();
    expect(await screen.findByText("Nenhuma ficha técnica")).toBeInTheDocument();
  });

  it("390 px vira cartões, sem tabela", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Ordens de produção" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("row", { name: /Rascunho/u });
    await screen.findByRole("row", { name: /Versão 1/u });
    await expectNoAxeViolations(document.body);
  });
});
