import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { ManualMovementDialog } from "./ManualMovementDialog";
import { ProductionTab } from "./ProductionTab";
import { LOC_LOJA, LOC_PRINCIPAL, PROD_CAFE, inventoryRoutes, newFake, productionRow, type FakeInventory } from "./test-fixtures";
import { TransferDialog } from "./TransferDialog";

/*
 * FIX-O13B (R2-M-02): durante a contagem cega, o servidor não manda a quem conta (sem aprovar inventário) o disponível da
 * prévia da transferência e da produção, nem o saldo resultante do movimento manual (`blindCount: true`, campos ausentes), e o
 * 409 de falta de estoque vem com a mensagem genérica, sem número. A tela não calcula nada: mostra "Oculto (contagem cega)"
 * onde o número não veio, não acusa "sem saldo" (o servidor não disse) e deixa a pessoa confirmar — quem decide é o servidor.
 * Dados SINTETICOS.
 */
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
const HIDDEN = "Oculto (contagem cega)";
const BLIND_409 = "Estoque insuficiente para esta operação. Este produto está em contagem cega: a quantidade disponível não é mostrada até a contagem terminar. Reduza a quantidade ou peça a quem aprova o inventário para conferir.";

type Row = Record<string, unknown>;
const omit = (row: Row, fields: readonly string[]): Row => Object.fromEntries(Object.entries(row).filter(([field]) => !fields.includes(field)));

/** O servidor falso de sempre, com o recorte da contagem cega por cima (como o servidor de verdade devolve a quem conta). */
function serveBlind(partial: Partial<FakeInventory> = {}) {
  server = newFake({ transfers: [], ...partial });
  const base = inventoryRoutes(server);
  routeApi(mocked, {
    ...base,
    get: (path, arg) => {
      const response = base.get!(path, arg) as { success: true; data: Row & { lines?: Row[] } };
      if (!/\/(transfers|production-orders)\/[^/]+\/preview$/u.test(path)) return response;
      const lines = (response.data.lines ?? []).map((line) => ({ ...omit(line, ["availableQtyMilli", "sufficient", "estimatedValueCents"]), blindCount: true }));
      return { ...response, data: { ...omit(response.data, ["sufficient", "estimatedValueCents", "estimatedConsumedValueCents", "estimatedOutputValueCents"]), lines, blindCountActive: true } };
    },
    post: (path, arg) => {
      const response = base.post!(path, arg) as { success: true; data: Row & { movements?: Row[] } };
      if (path !== "/api/inventory/v2/movements") return response;
      const movements = (response.data.movements ?? []).map((movement) => ({ ...omit(movement, ["resultingCompanyQtyMilli", "resultingLocationOnHandMilli", "lowStock", "resultingValueCents"]), blindCount: true }));
      return { ...response, data: { ...response.data, movements, blindCountActive: true } };
    },
  });
  setViewport(1280);
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("FIX-O13B: contagem cega nas prévias e escritas do estoque", () => {
  it("(a) prévia da transferência: 'Oculto' no disponível, sem acusar falta, e a confirmação fica liberada", async () => {
    serveBlind();
    const user = userEvent.setup();
    renderWithClient(<TransferDialog open onOpenChange={vi.fn()} initial={{ fromLocationId: LOC_PRINCIPAL.id, productId: PROD_CAFE.id, productName: PROD_CAFE.name }} />);
    const dialog = await screen.findByRole("dialog", { name: "Nova transferência" });
    await within(dialog).findAllByRole("option", { name: "Loja Centro" });
    await user.selectOptions(within(dialog).getByLabelText("Depósito de destino"), LOC_LOJA.id);
    await user.type(within(dialog).getByLabelText("Quantidade"), "5");
    await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));
    expect(await within(dialog).findByText(`Disponível na origem: ${HIDDEN}`)).toBeInTheDocument();
    expect(within(dialog).queryByText(/Sem saldo suficiente/u)).toBeNull();
    expect(within(dialog).queryByText(/Disponível na origem: \d/u)).toBeNull();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Confirmar transferência" })).toBeEnabled());
  });

  it("(b) o 409 genérico do servidor aparece como veio, sem número inventado", async () => {
    serveBlind({ failures: { "POST /transfers/:id/complete": apiError(409, "INVENTORY_INSUFFICIENT_STOCK", BLIND_409, { productId: PROD_CAFE.id, blindCount: true }) } });
    const user = userEvent.setup();
    renderWithClient(<TransferDialog open onOpenChange={vi.fn()} initial={{ fromLocationId: LOC_PRINCIPAL.id, productId: PROD_CAFE.id, productName: PROD_CAFE.name }} />);
    const dialog = await screen.findByRole("dialog", { name: "Nova transferência" });
    await within(dialog).findAllByRole("option", { name: "Loja Centro" });
    await user.selectOptions(within(dialog).getByLabelText("Depósito de destino"), LOC_LOJA.id);
    await user.type(within(dialog).getByLabelText("Quantidade"), "5");
    await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Confirmar transferência" })).toBeEnabled());
    await user.click(within(dialog).getByRole("button", { name: "Confirmar transferência" }));
    const alert = await within(dialog).findByText(BLIND_409);
    expect(alert.textContent ?? "").not.toMatch(/Disponível: \d/u);
  });

  it("(c) movimento manual: o saldo da empresa depois aparece como 'Oculto'", async () => {
    serveBlind();
    const user = userEvent.setup();
    renderWithClient(<ManualMovementDialog open onOpenChange={vi.fn()} initial={{ productId: PROD_CAFE.id, productName: PROD_CAFE.name, locationId: LOC_PRINCIPAL.id }} />);
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.selectOptions(within(dialog).getByLabelText("Tipo"), "output");
    await user.type(within(dialog).getByLabelText("Quantidade"), "1");
    await user.type(within(dialog).getByLabelText("Motivo"), "Perda SINTETICO");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    expect(await within(dialog).findByText(`Saldo da empresa depois: ${HIDDEN}`)).toBeInTheDocument();
    expect(within(dialog).queryByText(/Saldo da empresa depois: \d/u)).toBeNull();
  });

  it("(d) prévia da produção: 'Oculto' no disponível do componente, sem acusar falta, e a conclusão fica liberada", async () => {
    const draft = productionRow();
    serveBlind({ productionOrders: [draft] });
    renderWithClient(<ProductionTab />, `/dashboard/estoque?aba=producao&ordem=${draft.id}`);
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    const component = await within(dialog).findByRole("listitem", { name: /Leite integral/u });
    expect(within(component).getByText(`Disponível: ${HIDDEN}`)).toBeInTheDocument();
    expect(within(dialog).queryByText(/Sem saldo suficiente/u)).toBeNull();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Concluir produção" })).toBeEnabled());
  });
});
