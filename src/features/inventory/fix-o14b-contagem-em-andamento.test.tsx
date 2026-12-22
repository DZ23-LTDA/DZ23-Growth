import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { COUNT_IN_PROGRESS_MESSAGE, inventoryErrorInfo } from "./api";
import { BlocksPanel } from "./BlocksPanel";
import { ManualMovementDialog } from "./ManualMovementDialog";
import { ProductionTab } from "./ProductionTab";
import { ReservationsList } from "./ReservationsList";
import { TransferDialog } from "./TransferDialog";
import { LOC_LOJA, LOC_PRINCIPAL, PROD_CAFE, inventoryRoutes, newFake, productionRow, type FakeInventory } from "./test-fixtures";

/*
 * JUNÇÃO O14 (FIX-O14B, Ruling R-O14B-01): durante a contagem cega, quem não aprova inventário recebe 409
 * INVENTORY_COUNT_IN_PROGRESS na reserva, no bloqueio, no movimento manual e na conclusão da transferência e da produção. As
 * cinco telas mostram a mensagem pt-BR do servidor, sem número nenhum, e o formulário continua aberto (nada foi gravado).
 * Dados SINTÉTICOS.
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

const SERVER_MESSAGE = "Este produto está em contagem cega neste depósito. Reserva, bloqueio, movimento manual, "
  + "transferência e produção dele ficam parados até a contagem terminar. Espere o fim da contagem ou peça a quem aprova o inventário.";
const inProgress = () => apiError(409, "INVENTORY_COUNT_IN_PROGRESS", SERVER_MESSAGE, { locationId: LOC_PRINCIPAL.id, productIds: [PROD_CAFE.id], blindCount: true });
const MESSAGE = /está em contagem cega neste depósito/u;

function setup(ui: ReactElement, partial: Partial<FakeInventory> = {}, url?: string) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(1280);
  return url ? renderWithClient(ui, url) : renderWithClient(ui);
}

async function expectClearRefusal(dialog: HTMLElement) {
  const shown = await within(dialog).findByText(MESSAGE);
  expect(shown.textContent ?? "").toMatch(/Espere o fim da contagem ou peça a quem aprova o inventário/u);
  expect(shown.textContent ?? "").not.toMatch(/Disponível:|\d/u);
  expect(toasts.success).not.toHaveBeenCalled();
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("JUNÇÃO O14 — 409 INVENTORY_COUNT_IN_PROGRESS nas telas do estoque (Ruling R-O14B-01)", () => {
  it("inventoryErrorInfo: usa o texto do servidor; sem ele, o recado pt-BR fixo; nunca soma um número", () => {
    const info = inventoryErrorInfo(inProgress());
    expect(info).toMatchObject({ serverCode: "INVENTORY_COUNT_IN_PROGRESS", stale: false, message: SERVER_MESSAGE });
    const bare = inventoryErrorInfo(apiError(409, "INVENTORY_COUNT_IN_PROGRESS", "Falha na requisição (HTTP 409).", { availableQtyMilli: 7_000 }));
    expect(bare.message).toBe(COUNT_IN_PROGRESS_MESSAGE);
    expect(bare.message).not.toMatch(/\d/u);
  });

  it("reserva manual: mostra a mensagem e o diálogo continua aberto", async () => {
    setup(<ReservationsList />, { failures: { "POST /reservations": inProgress() } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Nova reserva" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova reserva" });
    await user.type(within(dialog).getByLabelText("Produto"), "Café");
    await user.click(await within(dialog).findByRole("button", { name: /Café torrado/u }));
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), LOC_PRINCIPAL.id);
    await user.type(within(dialog).getByLabelText("Quantidade"), "2");
    await user.type(within(dialog).getByLabelText("Motivo"), "Separado para retirada");
    await user.click(within(dialog).getByRole("button", { name: "Reservar" }));
    expect(await within(dialog).findByText(MESSAGE)).toBeInTheDocument();
    await expectClearRefusal(dialog);
  });

  it("bloqueio: mostra a mensagem e o diálogo continua aberto", async () => {
    setup(<BlocksPanel />, { blocks: [], failures: { "POST /blocks": inProgress() } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Novo bloqueio" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo bloqueio" });
    await user.type(within(dialog).getByLabelText("Produto"), "Café");
    await user.click(await within(dialog).findByRole("button", { name: /Café torrado/u }));
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), LOC_PRINCIPAL.id);
    await user.type(within(dialog).getByLabelText("Quantidade"), "1");
    await user.type(within(dialog).getByLabelText("Motivo"), "Caixa amassada");
    await user.click(within(dialog).getByRole("button", { name: "Bloquear" }));
    expect(await within(dialog).findByText(MESSAGE)).toBeInTheDocument();
    await expectClearRefusal(dialog);
  });

  it("movimento manual: mostra a mensagem e o botão Lançar continua disponível", async () => {
    setup(
      <ManualMovementDialog open onOpenChange={vi.fn()} initial={{ productId: PROD_CAFE.id, productName: PROD_CAFE.name, locationId: LOC_PRINCIPAL.id }} />,
      { failures: { "POST /movements": inProgress() } },
    );
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.selectOptions(within(dialog).getByLabelText("Tipo"), "output");
    await user.type(within(dialog).getByLabelText("Quantidade"), "1");
    await user.type(within(dialog).getByLabelText("Motivo"), "Avaria");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    expect(await within(dialog).findByText(MESSAGE)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Lançar" })).toBeEnabled();
    await expectClearRefusal(dialog);
  });

  it("conclusão da transferência: mostra a mensagem e nada fica concluído", async () => {
    setup(
      <TransferDialog open onOpenChange={vi.fn()} initial={{ fromLocationId: LOC_PRINCIPAL.id, productId: PROD_CAFE.id, productName: PROD_CAFE.name }} />,
      { transfers: [], failures: { "POST /transfers/:id/complete": inProgress() } },
    );
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Nova transferência" });
    await within(dialog).findAllByRole("option", { name: "Loja Centro" });
    await user.selectOptions(within(dialog).getByLabelText("Depósito de destino"), LOC_LOJA.id);
    await user.clear(within(dialog).getByLabelText("Quantidade"));
    await user.type(within(dialog).getByLabelText("Quantidade"), "5");
    await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));
    await user.click(await within(dialog).findByRole("button", { name: "Confirmar transferência" }));
    expect(await within(dialog).findByText(MESSAGE)).toBeInTheDocument();
    expect(within(dialog).queryByText("Transferência concluída")).not.toBeInTheDocument();
    await expectClearRefusal(dialog);
  });

  it("conclusão da produção: mostra a mensagem e a ordem continua em rascunho", async () => {
    const draft = productionRow();
    setup(<ProductionTab />, { failures: { "POST /production-orders/:id/complete": inProgress() } }, `/dashboard/estoque?aba=producao&ordem=${draft.id}`);
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Ordem de produção" });
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Concluir produção" })).toBeEnabled());
    await user.click(within(dialog).getByRole("button", { name: "Concluir produção" }));
    expect(await within(dialog).findByText(MESSAGE)).toBeInTheDocument();
    expect(within(dialog).queryByTestId("custo-real")).not.toBeInTheDocument();
    await expectClearRefusal(dialog);
  });
});
