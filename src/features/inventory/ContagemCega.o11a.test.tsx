import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, routeApi, setViewport } from "@/test/parties";

import { HoldDialog } from "./HoldDialog";
import { LotsList } from "./LotsList";
import { ManualMovementDialog } from "./ManualMovementDialog";
import { ReplenishmentList } from "./ReplenishmentList";
import { LOC_PRINCIPAL, PROD_CAFE, REPLENISHMENT_ITEMS, TURNOVER_ITEMS, id, inventoryRoutes, lotRow, newFake, type FakeInventory } from "./test-fixtures";
import { TransferDialog } from "./TransferDialog";
import { TurnoverTable } from "./TurnoverTable";

import type { LotRow, ReplenishmentItem, TurnoverItem } from "./api";

/*
 * FIX-O11A (REQ-F5-025): o servidor corta a quantidade em contagem cega também em lotes e análises (para quem não aprova
 * inventário: os campos não vêm e `blindCount: true`). A tela não inventa número nem situação: mostra "Oculto (contagem cega)"
 * onde o servidor não mandou o saldo — como os saldos da FIX-O10C. Dados SINTETICOS.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/catalog/lookups", async () => (await import("./test-fixtures")).catalogLookupsMock());
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

const mocked = apiMock(api);
let server: FakeInventory;
const HIDDEN = "Oculto (contagem cega)";

function serve(partial: Partial<FakeInventory>) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(1280);
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
});

describe("FIX-O11A: contagem cega nas telas de lotes e indicadores", () => {
  it("lotes: a linha em contagem cega mostra 'Oculto' nas quantidades; a outra segue com o número", async () => {
    const { onHandMilli: _a, reservedMilli: _b, blockedMilli: _c, availableMilli: _d, ...rest } = lotRow({ id: id(901), code: "L-CEGO", expiresOn: "2027-06-01" });
    const blind: LotRow = { ...rest, blindCount: true };
    serve({ lots: [blind, lotRow({ id: id(902), code: "L-VISIVEL", expiresOn: "2027-06-01", onHandMilli: 4_000, availableMilli: 4_000 })] });
    renderWithClient(<LotsList today="2026-12-15" />);
    const row = await screen.findByRole("row", { name: /L-CEGO/u });
    expect(within(row).getAllByText(HIDDEN).length).toBe(4);
    expect(within(screen.getByRole("row", { name: /L-VISIVEL/u })).queryByText(HIDDEN)).toBeNull();
  });

  it("giro: o produto em contagem cega mostra 'Oculto' no estoque médio, giro e cobertura (nunca 'saldo fora do estoque')", async () => {
    const { openingQtyMilli: _a, closingQtyMilli: _b, averageQtyMilli: _c, turnsByQuantity: _d, coverageDaysByQuantity: _e, value: _f, costUnknown: _g, ledgerConsistent: _h, ...rest } = TURNOVER_ITEMS[0]!;
    const blind: TurnoverItem = { ...rest, blindCount: true };
    serve({ turnover: [blind, TURNOVER_ITEMS[1]!] });
    renderWithClient(<TurnoverTable filters={{}} />, "/dashboard/estoque?aba=indicadores");
    const table = await screen.findByRole("table", { name: "Giro e cobertura" });
    const coffee = within(table).getByRole("row", { name: new RegExp(PROD_CAFE.name, "u") });
    expect(within(coffee).getAllByText(HIDDEN).length).toBeGreaterThanOrEqual(3);
    expect(within(coffee).queryByText(/saldo fora do estoque/u)).toBeNull();
  });

  it("reposição: o produto em contagem cega mostra 'Oculto' no disponível, na sugestão, na cobertura e na situação", async () => {
    const { onHandMilli: _a, reservedMilli: _b, blockedMilli: _c, expiredMilli: _d, availableMilli: _e, suggestedMilli: _f, status: _g, coverageDaysByQuantity: _h, ...rest } = REPLENISHMENT_ITEMS[0]!;
    const blind: ReplenishmentItem = { ...rest, blindCount: true };
    serve({ replenishment: [blind, REPLENISHMENT_ITEMS[1]!] });
    renderWithClient(<ReplenishmentList filters={{}} />, "/dashboard/estoque?aba=indicadores");
    const table = await screen.findByRole("table", { name: "Reposição" });
    const coffee = within(table).getByRole("row", { name: new RegExp(PROD_CAFE.name, "u") });
    expect(within(coffee).getAllByText(HIDDEN).length).toBeGreaterThanOrEqual(3);
    expect(within(coffee).queryByText("Comprar")).toBeNull();
  });
});

/*
 * FIX-O12E (T-O11-11): no seletor de lotes dos diálogos o lote em contagem cega mostra só o código e "Oculto (contagem cega)" —
 * nunca "Oculto (contagem cega) disponível". O lote visível segue com "N disponível".
 */
describe("FIX-O12E: seletor de lotes dos diálogos com contagem cega", () => {
  function blindLots() {
    const { onHandMilli: _a, reservedMilli: _b, blockedMilli: _c, availableMilli: _d, ...rest } = lotRow({ id: id(901), productId: PROD_CAFE.id, code: "L-CEGO", locationId: LOC_PRINCIPAL.id });
    const blind: LotRow = { ...rest, blindCount: true };
    return [blind, lotRow({ id: id(902), productId: PROD_CAFE.id, code: "L-VISIVEL", locationId: LOC_PRINCIPAL.id, availableMilli: 4_000 })];
  }
  const INITIAL = { productId: PROD_CAFE.id, productName: PROD_CAFE.name, locationId: LOC_PRINCIPAL.id };

  async function expectOptions(dialog: HTMLElement) {
    const blind = await within(dialog).findByRole("option", { name: /L-CEGO/u });
    expect(blind).toHaveTextContent("L-CEGO — Oculto (contagem cega)");
    expect(blind.textContent ?? "").not.toMatch(/disponível/u);
    expect(within(dialog).getByRole("option", { name: /L-VISIVEL/u })).toHaveTextContent(/L-VISIVEL — .*disponível/u);
  }

  it("reserva/bloqueio", async () => {
    serve({ lots: blindLots() });
    renderWithClient(<HoldDialog mode="reservation" open onOpenChange={vi.fn()} initial={INITIAL} />);
    await expectOptions(await screen.findByRole("dialog", { name: "Nova reserva" }));
  });

  it("movimento manual", async () => {
    serve({ lots: blindLots() });
    renderWithClient(<ManualMovementDialog open onOpenChange={vi.fn()} initial={INITIAL} />);
    await expectOptions(await screen.findByRole("dialog", { name: "Lançar movimento" }));
  });

  it("transferência", async () => {
    serve({ lots: blindLots() });
    renderWithClient(<TransferDialog open onOpenChange={vi.fn()} initial={{ fromLocationId: LOC_PRINCIPAL.id, productId: PROD_CAFE.id, productName: PROD_CAFE.name }} />);
    await expectOptions(await screen.findByRole("dialog", { name: "Nova transferência" }));
  });
});