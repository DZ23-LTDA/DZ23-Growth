import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { ShiftSalesList } from "./ShiftSalesList";
import { HASH, SHIFT, VENDA_1, fakeApi, installPosFake, makeSale, newPosFake, renderPos, type FakePos } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;

describe("ShiftSalesList — vendas do turno e cancelamento com prévia (F5-D7)", () => {
  beforeEach(() => {
    // Total do servidor (R$ 1,99) diferente de 2 × R$ 1,10: a lista mostra o gravado.
    server = newPosFake({ sales: [makeSale({ totalCents: 199, subtotalCents: 199 })] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("mostra o total que o servidor gravou e cancela só com motivo e o hash da prévia", async () => {
    const user = userEvent.setup();
    const { container } = renderPos(<ShiftSalesList shiftId={SHIFT} />);
    const table = await screen.findByRole("table", { name: "Vendas do turno" });
    expect(within(table).getByText(/R\$\s*1,99/u)).toBeInTheDocument();
    expect(within(table).queryByText(/R\$\s*2,20/u)).toBeNull();
    await expectNoAxeViolations(container);
    await user.click(within(table).getByRole("button", { name: /Cancelar a venda de R\$\s*1,99/u }));
    const dialog = await screen.findByRole("dialog", { name: "Cancelar a venda" });
    expect(await within(dialog).findByText(/Devolver R\$\s*2,20 em dinheiro/u)).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Cancelar a venda" });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Motivo"), "Cliente desistiu da compra");
    await user.click(confirm);
    await waitFor(() => expect(server.last("POST", new RegExp(`/api/pos/v2/sales/${VENDA_1}/cancel$`, "u"))?.arg).toMatchObject({ previewHash: HASH, reason: "Cliente desistiu da compra" }));
  });

  it("R-F6-57: venda feita sem internet mostra as duas datas quando são diferentes; as outras, só a hora gravada", async () => {
    server.sales = [
      makeSale({ id: "f6f6f6f6-0000-4000-8000-000000000201", totalCents: 201, createdAt: "2026-12-19T12:01:00.000Z", soldOfflineAt: "2026-12-19T01:40:00.000Z" }),
      makeSale({ id: "f6f6f6f6-0000-4000-8000-000000000202", totalCents: 202, createdAt: "2026-12-19T12:02:40.000Z", soldOfflineAt: "2026-12-19T12:02:10.000Z" }),
      makeSale({ id: "f6f6f6f6-0000-4000-8000-000000000203", totalCents: 203, createdAt: "2026-12-19T12:03:00.000Z", soldOfflineAt: null }),
    ];
    const { container } = renderPos(<ShiftSalesList shiftId={SHIFT} />);
    const table = await screen.findByRole("table", { name: "Vendas do turno" });
    const row = (value: RegExp) => within(table).getByText(value).closest("tr")!;
    expect(row(/R\$\s*2,01/u)).toHaveTextContent("Recebida em 19/12/2026 09:01");
    expect(row(/R\$\s*2,01/u)).toHaveTextContent("Feita sem internet em 18/12/2026 22:40");
    for (const value of [/R\$\s*2,02/u, /R\$\s*2,03/u]) {
      expect(row(value)).not.toHaveTextContent("Feita sem internet");
      expect(row(value)).not.toHaveTextContent("Recebida em");
    }
    await expectNoAxeViolations(container);
  });

  it("sem pos.delete não vê Cancelar venda", async () => {
    mocks.access.options = { denyActions: [["pos", "delete"]] };
    renderPos(<ShiftSalesList shiftId={SHIFT} />);
    const table = await screen.findByRole("table", { name: "Vendas do turno" });
    expect(within(table).queryByRole("button", { name: /Cancelar a venda/u })).toBeNull();
  });

  it("caixa em fechamento: o cancelamento fica parado com o motivo (o estorno entraria fora da contagem)", async () => {
    renderPos(<ShiftSalesList shiftId={SHIFT} closing />);
    const table = await screen.findByRole("table", { name: "Vendas do turno" });
    expect(within(table).getByRole("button", { name: /Cancelar a venda/u })).toBeDisabled();
    expect(screen.getByText(/cancele o fechamento antes de estornar uma venda/u)).toBeInTheDocument();
  });

  it("P-D7-d: mais vendas do que cabem numa página — \"Carregar mais vendas\" busca a próxima pelo cursor do servidor", async () => {
    const user = userEvent.setup();
    server.salesPageSize = 2;
    server.sales = [
      makeSale({ id: "f6f6f6f6-0000-4000-8000-000000000101", totalCents: 101, createdAt: "2026-12-19T12:01:00.000Z" }),
      makeSale({ id: "f6f6f6f6-0000-4000-8000-000000000102", totalCents: 102, createdAt: "2026-12-19T12:02:00.000Z" }),
      makeSale({ id: "f6f6f6f6-0000-4000-8000-000000000103", totalCents: 103, createdAt: "2026-12-19T12:03:00.000Z" }),
    ];
    renderPos(<ShiftSalesList shiftId={SHIFT} />);
    const table = await screen.findByRole("table", { name: "Vendas do turno" });
    expect(within(table).getByText(/R\$\s*1,02/u)).toBeInTheDocument();
    expect(within(table).queryByText(/R\$\s*1,03/u)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Carregar mais vendas" }));
    expect(await within(table).findByText(/R\$\s*1,03/u)).toBeInTheDocument();
    expect(server.last("GET", /\/api\/pos\/v2\/sales$/u)?.arg).toMatchObject({ query: { shiftId: SHIFT, limit: 200, cursor: "2" } });
    expect(screen.queryByRole("button", { name: "Carregar mais vendas" })).toBeNull();
  });

  it("G-08: enquanto a prévia do cancelamento não chega, o botão de confirmar fica desabilitado", async () => {
    const user = userEvent.setup();
    server.holds.push({ method: "GET", path: /\/cancel-preview$/u });
    renderPos(<ShiftSalesList shiftId={SHIFT} />);
    const table = await screen.findByRole("table", { name: "Vendas do turno" });
    await user.click(within(table).getByRole("button", { name: /Cancelar a venda de R\$\s*1,99/u }));
    const dialog = await screen.findByRole("dialog", { name: "Cancelar a venda" });
    await user.type(within(dialog).getByLabelText("Motivo"), "Cliente desistiu da compra");
    expect(within(dialog).getByText("Carregando a prévia…")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cancelar a venda" })).toBeDisabled();
  });

  it("FIX-F6-FINAL: qualquer venda do turno (também a cancelada, e em fechamento) abre o comprovante; quem só vê o caixa também", async () => {
    const user = userEvent.setup();
    mocks.access.options = { denyActions: [["pos", "delete"], ["pos", "create"], ["pos", "edit"]] };
    server.sales = [makeSale({ status: "cancelada" })];
    renderPos(<ShiftSalesList shiftId={SHIFT} closing />);
    await user.click(await screen.findByRole("button", { name: /^Comprovante da venda de R\$\s*2,20/u }));
    expect(await screen.findByRole("article", { name: "Comprovante da venda" })).toHaveTextContent("Padaria SINTETICO");
    expect(server.last("GET", /\/receipt$/u)?.path).toBe(`/api/pos/v2/sales/${VENDA_1}/receipt`);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("article", { name: "Comprovante da venda" })).toBeNull());
  });

  it("turno sem venda: estado vazio com o próximo passo", async () => {
    server.sales = [];
    renderPos(<ShiftSalesList shiftId={SHIFT} />);
    expect(await screen.findByText("Nenhuma venda neste turno")).toBeInTheDocument();
  });
});
