import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { setViewport } from "@/test/parties";

import { ServiceOrderDetail } from "./ServiceOrderDetail";
import { ORDER_ID, installFake, makeBilling, makeOrder, newFake, renderOs, type FakeServiceOrders, type OsApiMock } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({}) };
});

/*
 * FIX-O10C (1B-M-01): a prévia do faturamento mostra, na linha da peça, o que voltou ao estoque depois da conclusão e não é
 * cobrado. Quantidade e total vêm do servidor (a tela não desconta nada). Dados SINTETICOS.
 */
const mockedApi = api as unknown as OsApiMock;
let fake: FakeServiceOrders;

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  fake = newFake({ orders: [makeOrder({ status: "concluida" })] });
  installFake(mockedApi, fake);
});

describe("BillDialog — peça devolvida depois da conclusão (FIX-O10C)", () => {
  it("a linha da peça diz quanto foi devolvido e não cobrado; o total é o do servidor", async () => {
    const base = makeBilling();
    fake.forced.set(`GET /api/service-orders/${ORDER_ID}/billing/preview`, () => ({
      success: true,
      data: {
        ...base,
        lines: base.lines.map((line) => (line.kind === "peca" ? { ...line, qtyMilli: 1000, returnedQtyMilli: 1000, totalCents: 5000 } : { ...line, returnedQtyMilli: 0 })),
        totalCents: 20_000,
        serviceOrderTotalCents: 24_999,
      },
    }));
    const user = userEvent.setup();
    renderOs(<ServiceOrderDetail id={ORDER_ID} />, `/dashboard/ordens-de-servico/${ORDER_ID}`);
    await user.click(await screen.findByRole("button", { name: "Faturar" }));
    const dialog = await screen.findByRole("dialog", { name: "Faturar a ordem de serviço" });
    expect(await within(dialog).findByText(/Devolvida ao estoque: 1 .*\(não cobrada\)/u)).toBeInTheDocument();
    expect(within(dialog).getByText("R$ 200,00")).toBeInTheDocument();
  });
});
