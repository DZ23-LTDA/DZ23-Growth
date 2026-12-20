import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { BalancesList } from "./BalancesList";
import { LOC_LOJA, LOC_PRINCIPAL, PROD_CAFE, PROD_LEITE, balanceRow, inventoryRoutes, lotRow, newFake, type FakeInventory } from "./test-fixtures";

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
  return renderWithClient(<BalancesList />);
}

const getCalls = (path: string) => server.calls.filter((call) => call.method === "GET" && call.path === path);

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Saldos do estoque (F5-F2)", () => {
  it("disponível = em mãos − reservado − bloqueado vindo do servidor", async () => {
    setup({
      balances: [
        balanceRow(),
        // O servidor manda 4,5 de disponível mesmo com 8 − 1 − 1 = 6: a tela mostra o que veio, nunca refaz a conta.
        balanceRow({ productId: PROD_LEITE.id, productName: PROD_LEITE.name, onHandMilli: 8_000, reservedMilli: 1_000, blockedMilli: 1_000, availableMilli: 4_500 }),
      ],
    });
    const first = await screen.findByRole("row", { name: /Café torrado/u });
    const cells = within(first).getAllByRole("cell");
    expect(cells[3]).toHaveTextContent("10");
    expect(cells[4]).toHaveTextContent("2");
    expect(cells[5]).toHaveTextContent("1");
    expect(cells[6]).toHaveTextContent("7");
    const second = screen.getByRole("row", { name: /Leite integral/u });
    expect(within(second).getAllByRole("cell")[6]).toHaveTextContent("4,5");
  });

  it("FIX-O10C 1B-B-04: contagem cega em andamento — o servidor não manda a quantidade e a tela diz que está oculta", async () => {
    const { onHandMilli: _a, reservedMilli: _b, blockedMilli: _c, availableMilli: _d, companyQtyMilli: _e, ...rest } = balanceRow();
    setup({ balances: [{ ...rest, blindCount: true }] });
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(within(row).getAllByText("Oculto (contagem cega)")).toHaveLength(4);
    expect(within(row).queryByText(/NaN|undefined/u)).toBeNull();
  });

  it("mostra valor em estoque em reais e esconde o custo de quem não pode ver", async () => {
    setup();
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(within(row).getByText(/R\$\s*40,00/u)).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Valor em estoque" })).toBeInTheDocument();
  });

  it("sem permissão de custo não há coluna de valor nem nenhum R$", async () => {
    setup({ costVisible: false, balances: [balanceRow({ stockValueCents: undefined, averageUnitCost: undefined })] });
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(screen.queryByRole("columnheader", { name: "Valor em estoque" })).not.toBeInTheDocument();
    expect(row.textContent ?? "").not.toMatch(/R\$/u);
  });

  it("custo desconhecido aparece com a próxima ação", async () => {
    setup({ balances: [balanceRow({ costUnknown: true, stockValueCents: 0 })] });
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(within(row).getByText(/custo desconhecido — lance uma entrada com custo/iu)).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { name: /Lançar entrada com custo: Café torrado/u }));
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    expect(within(dialog).getByLabelText("Tipo")).toHaveValue("entry");
  });

  it("o detalhe abre o custo médio com 4 casas; a lista não mostra", async () => {
    setup({ balances: [balanceRow({ averageUnitCost: "11.0000", stockValueCents: 11_000 })] });
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(row.textContent ?? "").not.toMatch(/11,0000/u);
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { name: /Detalhes de Café torrado/u }));
    const panel = await screen.findByRole("dialog", { name: "Detalhe do saldo" });
    expect(within(panel).getByText("R$ 11,0000")).toBeInTheDocument();
    expect(within(panel).getByText(/R\$\s*110,00/u)).toBeInTheDocument();
  });

  it("filtros chamam o servidor: depósito e 'só abaixo do mínimo'", async () => {
    setup({ balances: [balanceRow(), balanceRow({ productId: PROD_LEITE.id, productName: PROD_LEITE.name, belowMinimum: true })] });
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Café torrado/u });
    await user.selectOptions(screen.getByLabelText("Depósito"), LOC_LOJA.id);
    await waitFor(() => expect(getCalls("/api/inventory/v2/balances").some((call) => call.query?.locationId === LOC_LOJA.id)).toBe(true));
    await user.selectOptions(screen.getByLabelText("Depósito"), "");
    await user.click(screen.getByRole("checkbox", { name: "Só abaixo do mínimo" }));
    await waitFor(() => expect(getCalls("/api/inventory/v2/balances").some((call) => call.query?.belowMinimum === "true")).toBe(true));
    await waitFor(() => expect(screen.queryByRole("row", { name: /Café torrado/u })).not.toBeInTheDocument());
    expect(screen.getByText("Abaixo do mínimo")).toBeInTheDocument();
  });

  it("filtra por lote escolhido na lista de lotes do servidor", async () => {
    setup({ lots: [lotRow()] });
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Café torrado/u });
    await user.selectOptions(await screen.findByLabelText("Lote"), lotRow().id);
    await waitFor(() => expect(getCalls("/api/inventory/v2/balances").some((call) => call.query?.lotId === lotRow().id)).toBe(true));
  });

  it("vendedor vê saldos e não vê Transferir", async () => {
    accessState.options = { denyActions: [["inventory", "create"], ["inventory", "edit"], ["inventory", "approve"], ["inventory", "delete"]] };
    setup();
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(within(row).getByRole("button", { name: /Detalhes de Café torrado/u })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Transferir/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Lançar movimento" })).not.toBeInTheDocument();
  });

  it("quem pode criar vê Transferir e abre a transferência já com o produto e o depósito", async () => {
    setup();
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    await user.click(within(row).getByRole("button", { name: /Transferir Café torrado/u }));
    const dialog = await screen.findByRole("dialog", { name: "Nova transferência" });
    expect(within(dialog).getByLabelText("Depósito de origem")).toHaveValue(LOC_PRINCIPAL.id);
    expect(within(dialog).getByText(PROD_CAFE.name)).toBeInTheDocument();
  });

  it("390 px vira cartões, sem tabela", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Saldos" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.getByText("Disponível")).toBeInTheDocument();
  });

  it("carregando: mostra o estado de carregamento", () => {
    server = newFake();
    mocked.get.mockImplementation(() => new Promise(() => undefined));
    setViewport(1280);
    renderWithClient(<BalancesList />);
    expect(screen.getByText("Carregando os saldos…")).toBeInTheDocument();
  });

  it("vazio: diz o passo seguinte", async () => {
    setup({ balances: [] });
    expect(await screen.findByText("Nenhum saldo encontrado")).toBeInTheDocument();
    expect(screen.getByText(/Lance uma entrada/u)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Lançar movimento" }).length).toBeGreaterThan(0);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Lançar a primeira entrada" }));
    expect(await screen.findByRole("dialog", { name: "Lançar movimento" })).toBeInTheDocument();
  });

  it("erro: 'Tentar de novo' busca outra vez", async () => {
    setup({ failures: { "GET /balances": apiError(500, "INTERNAL", "Falha.") } });
    const user = userEvent.setup();
    const retry = await screen.findByRole("button", { name: "Tentar de novo" });
    server.failures = {};
    await user.click(retry);
    expect(await screen.findByRole("row", { name: /Café torrado/u })).toBeInTheDocument();
  });

  it("sem permissão do servidor (403): mostra o estado de sem permissão", async () => {
    setup({ failures: { "GET /balances": apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso.") } });
    expect(await screen.findByText(/Sem permissão/u)).toBeInTheDocument();
  });

  it("FIX-O7 G-12: trocar o depósito ou o produto volta o filtro de lote para 'todos'", async () => {
    setup({ lots: [lotRow()] });
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Café torrado/u });
    const lot = await screen.findByLabelText("Lote");
    await user.selectOptions(lot, lotRow().id);
    expect(lot).toHaveValue(lotRow().id);
    await user.selectOptions(screen.getByLabelText("Depósito"), LOC_LOJA.id);
    expect(screen.getByLabelText("Lote")).toHaveValue("");
    await waitFor(() => expect(getCalls("/api/inventory/v2/balances").some((call) => call.query?.locationId === LOC_LOJA.id && call.query?.lotId === undefined)).toBe(true));
    await user.selectOptions(screen.getByLabelText("Lote"), lotRow().id);
    await user.type(screen.getByRole("textbox", { name: "Produto" }), "Leite");
    await user.click(await screen.findByRole("button", { name: /Leite integral/u }));
    expect(screen.getByLabelText("Lote")).toHaveValue("");
  });

  it("FIX-O7 G-15: o mesmo produto em dois depósitos tem botões com nomes diferentes para o leitor de tela", async () => {
    setup({ balances: [balanceRow(), balanceRow({ locationId: LOC_LOJA.id, locationCode: LOC_LOJA.code, businessUnitId: LOC_LOJA.businessUnitId })] });
    await screen.findAllByRole("row", { name: /Café torrado/u });
    const details = screen.getAllByRole("button", { name: /^Detalhes de Café torrado/u }).map((button) => button.getAttribute("aria-label"));
    expect(new Set(details).size).toBe(2);
    expect(screen.getByRole("button", { name: /Detalhes de Café torrado.* — LOJA/u })).toBeInTheDocument();
    const transfers = screen.getAllByRole("button", { name: /^Transferir Café torrado/u }).map((button) => button.getAttribute("aria-label"));
    expect(new Set(transfers).size).toBe(2);
  });

  it("FIX-O7 G-21: sem permissão de custo, valores que viessem do servidor continuam fora da tela", async () => {
    setup({ costVisible: false, balances: [balanceRow({ stockValueCents: 9_900, averageUnitCost: "9.9000" })] });
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(row.textContent ?? "").not.toMatch(/R\$/u);
    await user.click(within(row).getByRole("button", { name: /Detalhes de Café torrado/u }));
    const panel = await screen.findByRole("dialog", { name: "Detalhe do saldo" });
    expect(panel.textContent ?? "").not.toMatch(/R\$|9,9000/u);
  });

  it("FIX-O7 P-e: a quantidade aparece com a unidade de medida do catálogo", async () => {
    setup();
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    const cells = within(row).getAllByRole("cell");
    expect(cells[3]).toHaveTextContent("10 PCT");
    expect(cells[6]).toHaveTextContent("7 PCT");
  });

  it("FIX-O7 P-e: o filtro de unidade mostra o nome da unidade (só as que aparecem nos depósitos)", async () => {
    setup();
    await screen.findByRole("row", { name: /Café torrado/u });
    const unit = await screen.findByLabelText("Unidade");
    expect(await within(unit).findByRole("option", { name: "Filial Centro" })).toBeInTheDocument();
    expect(within(unit).queryByRole("option", { name: "Filial Norte" })).not.toBeInTheDocument();
    expect(within(unit).queryByRole("option", { name: /Unidade 1/u })).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("row", { name: /Café torrado/u });
    await expectNoAxeViolations(document.body);
  });
});
