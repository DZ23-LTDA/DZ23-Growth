import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { MovementsKardex } from "./MovementsKardex";
import { NEW_HASH, PROD_CAFE, id, inventoryRoutes, movementRow, newFake, type FakeInventory } from "./test-fixtures";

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

const MANUAL_ENTRY = movementRow({
  id: id(102), kind: "entry", origin: { kind: "estoque_manual", id: "chave-manual-0001", lineId: PROD_CAFE.id }, inQtyMilli: 5_000, outQtyMilli: 0,
  resultingCompanyQtyMilli: 10_000, valueCents: 2_000, resultingValueCents: 4_000, averageUnitCost: "0.4000", createdAt: "2026-12-13T10:00:00.000Z",
});

function setup(partial: Partial<FakeInventory> = {}, width = 1280) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<MovementsKardex />);
}

const posts = (pattern: RegExp) => server.calls.filter((call) => call.method === "POST" && pattern.test(call.path));

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Movimentos do estoque — kardex com custo (F5-F2)", () => {
  it("kardex leva à origem do movimento", async () => {
    setup({ movements: [movementRow(), MANUAL_ENTRY] });
    const row = await screen.findByRole("row", { name: /Venda/u });
    const link = within(row).getByRole("link", { name: "Venda" });
    expect(link).toHaveAttribute("href", `/dashboard/vendas?documento=${id(501)}`);
    const manual = screen.getAllByRole("row").find((candidate) => within(candidate).queryByText("Lançamento manual"));
    expect(manual).toBeDefined();
    expect(within(manual!).queryByRole("link")).not.toBeInTheDocument();
  });

  it("mostra data, tipo, depósito, entrada, saída, saldo e valor do servidor", async () => {
    setup({ movements: [movementRow()] });
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    const text = row.textContent ?? "";
    expect(text).toMatch(/14\/12\/2026/u);
    expect(text).toMatch(/Venda/u);
    expect(text).toMatch(/Depósito principal/u);
    const cells = within(row).getAllByRole("cell");
    expect(cells[5]).toHaveTextContent("—");
    expect(cells[6]).toHaveTextContent("3");
    expect(cells[7]).toHaveTextContent("7");
    expect(cells[8]).toHaveTextContent(/R\$\s*12,00/u);
  });

  // FIX-O11A (triagem O10, I1-a): com contagem cega o servidor não manda entrada, saída nem valor do movimento (somá-los daria o
  // saldo). A tela mostra "Oculto (contagem cega)" e não quebra.
  it("contagem cega: entrada, saída e saldo aparecem como 'Oculto (contagem cega)', sem quebrar", async () => {
    const { inQtyMilli: _a, outQtyMilli: _b, resultingCompanyQtyMilli: _c, valueCents: _d, resultingValueCents: _e, averageUnitCost: _f, ...rest } = movementRow();
    setup({ movements: [{ ...rest, blindCount: true }] });
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    const cells = within(row).getAllByRole("cell");
    expect(cells[5]).toHaveTextContent("Oculto (contagem cega)");
    expect(cells[6]).toHaveTextContent("Oculto (contagem cega)");
    expect(cells[7]).toHaveTextContent("Oculto (contagem cega)");
  });
  // FIX-O12E (T-O11-11): o valor ausente por contagem cega não pode parecer "zero" ("—"); sem contagem cega e sem custo visível segue "—".
  it("contagem cega: a coluna Valor e o detalhe dizem \"Oculto (contagem cega)\", não \"—\"", async () => {
    const { inQtyMilli: _a, outQtyMilli: _b, resultingCompanyQtyMilli: _c, valueCents: _d, resultingValueCents: _e, averageUnitCost: _f, ...rest } = movementRow();
    setup({ movements: [{ ...rest, blindCount: true }] });
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(within(row).getAllByRole("cell")[8]).toHaveTextContent("Oculto (contagem cega)");
    await user.click(within(row).getByRole("button", { name: /Detalhes do movimento de Café torrado/u }));
    const panel = await screen.findByRole("dialog", { name: "Detalhe do movimento" });
    expect(within(panel).getByText("Valor do movimento").nextElementSibling).toHaveTextContent("Oculto (contagem cega)");
    expect(within(panel).getByText("Valor em estoque depois (empresa)").nextElementSibling).toHaveTextContent("Oculto (contagem cega)");
  });

  it("sem contagem cega e sem valor no movimento (custo não informado) a coluna Valor e o detalhe seguem com \"—\"", async () => {
    setup({ movements: [movementRow({ valueCents: undefined, resultingValueCents: undefined, averageUnitCost: undefined })] });
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(within(row).getAllByRole("cell")[8]).toHaveTextContent("—");
    await user.click(within(row).getByRole("button", { name: /Detalhes do movimento de Café torrado/u }));
    const panel = await screen.findByRole("dialog", { name: "Detalhe do movimento" });
    expect(within(panel).getByText("Valor do movimento").nextElementSibling).toHaveTextContent("—");
    expect(panel.textContent ?? "").not.toMatch(/Oculto/u);
  });

  it("o custo médio depois do movimento só aparece no detalhe, com 4 casas", async () => {
    setup();
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(row.textContent ?? "").not.toMatch(/0,4000/u);
    await user.click(within(row).getByRole("button", { name: /Detalhes do movimento de Café torrado/u }));
    const panel = await screen.findByRole("dialog", { name: "Detalhe do movimento" });
    expect(within(panel).getByText("R$ 0,4000")).toBeInTheDocument();
    expect(within(panel).getByText(/R\$\s*28,00/u)).toBeInTheDocument();
  });

  it("sem permissão de custo o extrato mostra só quantidades", async () => {
    setup({ costVisible: false, movements: [movementRow({ valueCents: undefined, resultingValueCents: undefined, averageUnitCost: undefined })] });
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(screen.queryByRole("columnheader", { name: "Valor" })).not.toBeInTheDocument();
    expect(row.textContent ?? "").not.toMatch(/R\$/u);
  });

  it("FIX-O7 G-21: sem permissão de custo, valores que viessem do servidor continuam fora da tela e do detalhe", async () => {
    setup({ costVisible: false, movements: [movementRow({ valueCents: 1_200, resultingValueCents: 2_800, averageUnitCost: "0.4000" })] });
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    expect(row.textContent ?? "").not.toMatch(/R\$/u);
    await user.click(within(row).getByRole("button", { name: /Detalhes do movimento de Café torrado/u }));
    const panel = await screen.findByRole("dialog", { name: "Detalhe do movimento" });
    expect(panel.textContent ?? "").not.toMatch(/R\$|0,4000/u);
  });

  it("FIX-O7 P-e: entrada, saída e saldo aparecem com a unidade de medida do catálogo", async () => {
    setup({ movements: [movementRow()] });
    const row = await screen.findByRole("row", { name: /Café torrado/u });
    const cells = within(row).getAllByRole("cell");
    expect(cells[6]).toHaveTextContent("3 PCT");
    expect(cells[7]).toHaveTextContent("7 PCT");
  });

  it("só movimento manual tem Estornar, e só para quem aprova", async () => {
    setup({ movements: [movementRow(), MANUAL_ENTRY] });
    await screen.findByRole("row", { name: /Venda/u });
    expect(screen.getAllByRole("button", { name: /^Estornar movimento/u })).toHaveLength(1);
  });

  it("comprador sem aprovar não vê Estornar", async () => {
    accessState.options = { denyActions: [["inventory", "approve"]] };
    setup({ movements: [MANUAL_ENTRY] });
    await screen.findByRole("row", { name: /Café torrado/u });
    expect(screen.queryByRole("button", { name: /^Estornar movimento/u })).not.toBeInTheDocument();
  });

  it("valor derivado aparece como estimado e o resultado mostra o real", async () => {
    setup({ movements: [MANUAL_ENTRY], estimatedCents: 2_000, realCents: 2_150 });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Estornar movimento/u }));
    const dialog = await screen.findByRole("dialog", { name: "Estornar movimento" });
    const estimated = await within(dialog).findByTestId("valor-estimado");
    expect(estimated).toHaveTextContent(/estimado/iu);
    expect(estimated).toHaveTextContent(/R\$\s*20,00/u);
    expect(within(dialog).getByText(/Vai sair do estoque/u)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText("Motivo"), "Entrada lançada em duplicidade");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar estorno" }));
    await waitFor(() => expect(posts(/\/reverse$/u)).toHaveLength(1));
    const body = posts(/\/reverse$/u)[0]!.body;
    expect(body).toMatchObject({ previewHash: "a".repeat(64), reason: "Entrada lançada em duplicidade" });
    expect(String(body?.idempotencyKey).length).toBeGreaterThanOrEqual(16);
    const real = await within(dialog).findByTestId("valor-real");
    expect(real).toHaveTextContent(/R\$\s*21,50/u);
    expect(toasts.success).toHaveBeenCalled();
  });

  it("estorno sem o motivo não vai ao servidor", async () => {
    setup({ movements: [MANUAL_ENTRY] });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Estornar movimento/u }));
    const dialog = await screen.findByRole("dialog", { name: "Estornar movimento" });
    await within(dialog).findByTestId("valor-estimado");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar estorno" }));
    expect(await within(dialog).findByText(/Diga o motivo/u)).toBeInTheDocument();
    expect(posts(/\/reverse$/u)).toHaveLength(0);
  });

  it("prévia velha (409): avisa e recarrega a prévia, sem estornar", async () => {
    setup({ movements: [MANUAL_ENTRY] });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Estornar movimento/u }));
    const dialog = await screen.findByRole("dialog", { name: "Estornar movimento" });
    await within(dialog).findByTestId("valor-estimado");
    server.hash = NEW_HASH;
    await user.type(within(dialog).getByLabelText("Motivo"), "Conferência do depósito");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar estorno" }));
    expect(await within(dialog).findByText(/mudou depois da prévia/u)).toBeInTheDocument();
    await waitFor(() => expect(server.calls.filter((call) => /reverse-preview$/u.test(call.path)).length).toBeGreaterThanOrEqual(2));
    await user.click(await within(dialog).findByRole("button", { name: "Confirmar estorno" }));
    await waitFor(() => expect(posts(/\/reverse$/u)).toHaveLength(2));
    expect(posts(/\/reverse$/u)[1]!.body).toMatchObject({ previewHash: NEW_HASH });
  });

  it("sem permissão de custo a prévia do estorno diz isso e não mostra valor", async () => {
    setup({ movements: [{ ...MANUAL_ENTRY }], costVisible: false });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Estornar movimento/u }));
    const dialog = await screen.findByRole("dialog", { name: "Estornar movimento" });
    expect(await within(dialog).findByText(/Custo: sem permissão para ver/u)).toBeInTheDocument();
    expect(dialog.textContent ?? "").not.toMatch(/R\$/u);
  });

  it("filtra por depósito e por produto no servidor", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Café torrado/u });
    await user.selectOptions(screen.getByLabelText("Depósito"), id(2));
    await waitFor(() => expect(server.calls.some((call) => call.path === "/api/inventory/v2/movements" && call.query?.locationId === id(2))).toBe(true));
  });

  it("vazio: explica que nada foi movimentado e o que fazer", async () => {
    setup({ movements: [] });
    expect(await screen.findByText("Nenhum movimento encontrado")).toBeInTheDocument();
    expect(screen.getByText(/Entradas, saídas, vendas e transferências aparecem aqui/u)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ir para os saldos" })).toHaveAttribute("href", "/dashboard/estoque?aba=saldos");
  });

  it("erro: 'Tentar de novo' busca outra vez", async () => {
    setup({ failures: { "GET /movements": apiError(500, "INTERNAL", "Falha.") } });
    const user = userEvent.setup();
    const retry = await screen.findByRole("button", { name: "Tentar de novo" });
    server.failures = {};
    await user.click(retry);
    expect(await screen.findByRole("row", { name: /Café torrado/u })).toBeInTheDocument();
  });

  it("390 px vira cartões, sem tabela", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Movimentos" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup({ movements: [movementRow(), MANUAL_ENTRY] });
    await screen.findAllByRole("row", { name: /Café torrado/u });
    await expectNoAxeViolations(document.body);
  });
});
