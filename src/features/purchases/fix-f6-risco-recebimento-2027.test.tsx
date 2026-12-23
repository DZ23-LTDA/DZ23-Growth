import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import type { ReceiptPreview } from "./api";
import { ReceiptForm } from "./ReceiptForm";
import { ReceiptsList } from "./ReceiptsList";
import { PRODUTO_FARINHA, fakeApi, installFake, makeReceipt, newFake, renderPurchases, type FakePurchases } from "./test-utils";

/*
 * FIX-F6-RISCO (item b): recebimento feito à mão de 2027 em diante. A CBS e o IBS são cobrados por fora: a tela pede o valor cobrado,
 * avisa quando ele falta e lista os recebimentos que nunca receberam a nota. Quem decide se o aviso vale é o servidor (`chargedAmount`).
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;
const LINE = {
  id: "dddddddd-0000-4000-8000-000000000001", lineNo: 1, orderLineId: null, productId: PRODUTO_FARINHA, qtyMilli: 12000, purchaseUnit: "UN", conversionFactor4: 10000,
  stockQtyMilli: 12000, unitPriceCents: 1000, discountCents: 0, ipiCents: 0, icmsStCents: 0, productCents: 12000, costCents: 12000, lot: null, stockMovementId: null,
};
const MESSAGE = "De 2027 em diante a CBS e o IBS são cobrados por fora do preço. Informe o valor cobrado pelo fornecedor (boleto ou fatura).";
const FIELD = /Valor cobrado pelo fornecedor/u;

async function openConfirm(extra: Partial<ReceiptPreview> = { chargedAmount: { status: "nao_informado", message: MESSAGE } }) {
  const receipt = makeReceipt({ status: "em_conferencia", lines: [LINE] });
  server.receipts = [receipt];
  server.receiptPreview = {
    receipt, stockEffects: [{ lineId: LINE.id, productId: PRODUTO_FARINHA, qtyMilli: 12000, valueCents: 12000, estimatedAverageCost: "11.0000" }],
    previewHash: "c".repeat(64), costVisible: true, pendingDivergenceIds: [], canAcceptDivergences: true, ...extra,
  };
  server.receiptConfirm = { receipt: { ...receipt, status: "confirmado", payableDocumentId: "p" }, movements: [], orderStatus: null, replayed: false };
  const view = renderPurchases(<ReceiptForm receiptId={receipt.id} onOpenChange={vi.fn()} />);
  await userEvent.click(await screen.findByRole("button", { name: "Ver prévia da entrada" }));
  await userEvent.click(within(await screen.findByLabelText("Prévia da entrada no estoque")).getByRole("button", { name: "Confirmar entrada no estoque" }));
  return { ...view, dialog: await screen.findByRole("dialog", { name: "Confirmar a entrada no estoque" }) };
}
const sent = () => server.last("POST", /\/confirm$/u)?.arg as Record<string, unknown>;

describe("Recebimento feito à mão de 2027: valor cobrado e lista sem nota (FIX-F6-RISCO b)", () => {
  beforeEach(() => {
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("pede o valor cobrado, explica por quê e o manda em centavos", async () => {
    const { dialog } = await openConfirm();
    const field = within(dialog).getByLabelText(FIELD);
    expect(field).toHaveAccessibleDescription(expect.stringContaining("CBS e o IBS são cobrados por fora"));
    await userEvent.type(field, "130,32");
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(sent()).toMatchObject({ chargedCents: 13032 }));
  });

  it("sem o valor cobrado, confirma sem ele e o resultado diz que falta conferir a conta", async () => {
    const { dialog } = await openConfirm();
    server.receiptConfirm = { ...server.receiptConfirm!, chargedAmount: { status: "nao_informado" } };
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(server.count("POST", /\/confirm$/u)).toBe(1));
    expect(sent()).not.toHaveProperty("chargedCents");
    expect(await screen.findByText(/valor cobrado não foi informado/u)).toBeInTheDocument();
  });

  it("valor que não é dinheiro não é enviado, e o erro fica no campo", async () => {
    const { dialog } = await openConfirm();
    await userEvent.type(within(dialog).getByLabelText(FIELD), "abc");
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    expect(within(dialog).getByLabelText(FIELD)).toBeInvalid();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/Valor cobrado/u);
    expect(server.count("POST", /\/confirm$/u)).toBe(0);
  });

  it("mudar o valor depois de um erro muda a chave de envio; o mesmo valor repete a chave", async () => {
    const { dialog } = await openConfirm();
    const field = within(dialog).getByLabelText(FIELD);
    const press = async () => {
      server.failNext("POST", /\/confirm$/u, new Error("sem rede"));
      const before = server.count("POST", /\/confirm$/u);
      await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
      await waitFor(() => expect(server.count("POST", /\/confirm$/u)).toBe(before + 1));
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Confirmar" })).toBeEnabled());
      return sent().idempotencyKey;
    };
    await userEvent.type(field, "130,32");
    const first = await press();
    expect(await press()).toBe(first);
    await userEvent.clear(field);
    await userEvent.type(field, "130,33");
    expect(await press()).not.toBe(first);
  });

  it("recebimento em que o servidor não pede o valor (2026 ou com nota): sem campo e sem aviso", async () => {
    const { dialog } = await openConfirm({});
    expect(within(dialog).queryByLabelText(FIELD)).toBeNull();
  });

  it("a lista \"Sem nota\" pede o filtro ao servidor e diz se o valor cobrado foi informado", async () => {
    server.receipts = [
      { ...makeReceipt({ status: "confirmado" }), chargedAmount: { status: "nao_informado" } },
      { ...makeReceipt({ status: "confirmado" }), chargedAmount: { status: "informado", chargedCents: 13032 } },
      { ...makeReceipt({ status: "confirmado" }), chargedAmount: { status: "informado" } },
      makeReceipt({ status: "confirmado" }),
    ];
    const { container } = renderPurchases(<ReceiptsList onOpen={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Sem nota" }));
    await waitFor(() => expect(server.last("GET", /\/api\/purchases\/receipts$/u)?.arg).toMatchObject({ query: { withoutNote: "true" } }));
    const table = await screen.findByRole("table", { name: "Recebimentos" });
    expect(await within(table).findByRole("columnheader", { name: "Valor cobrado" })).toBeInTheDocument();
    expect(within(table).getByText("Não informado")).toBeInTheDocument();
    expect(within(table).getByText(/R\$\s*130,32/u)).toBeInTheDocument();
    expect(within(table).getByText("Informado")).toBeInTheDocument();
    expect(screen.getByText(/nunca receberam a nota/u)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole("button", { name: "Todos" }));
    await waitFor(() => expect(screen.queryByRole("columnheader", { name: "Valor cobrado" })).toBeNull());
  });

  it("lista \"Sem nota\" vazia diz que todos têm nota", async () => {
    renderPurchases(<ReceiptsList onOpen={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Sem nota" }));
    expect(await screen.findByText("Nenhum recebimento sem nota")).toBeInTheDocument();
  });

  it("390 px: a lista vira cartões com o valor cobrado", async () => {
    setViewport(390);
    server.receipts = [{ ...makeReceipt({ status: "confirmado" }), chargedAmount: { status: "nao_informado" } }];
    renderPurchases(<ReceiptsList onOpen={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Sem nota" }));
    expect(await within(await screen.findByRole("list", { name: "Recebimentos" })).findByText("Não informado")).toBeInTheDocument();
  });
});