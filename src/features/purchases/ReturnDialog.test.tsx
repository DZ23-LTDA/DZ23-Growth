import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import type { PurchaseReturn, Receipt, ReturnPreview } from "./api";
import { ReturnDialog } from "./ReturnDialog";
import { ReturnsList } from "./ReturnsList";
import { FORNECEDOR_A, PRODUTO_FARINHA, apiError, fakeApi, installFake, makeReceipt, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

const HASH = "b".repeat(64);
const LINE_ID = "dddddddd-0000-4000-8000-000000000001";
const RECEIPT: Receipt = makeReceipt({
  status: "confirmado",
  confirmedAt: "2026-12-12T10:00:00.000Z",
  lines: [{
    id: LINE_ID, lineNo: 1, orderLineId: null, productId: PRODUTO_FARINHA, qtyMilli: 10000, purchaseUnit: "UN", conversionFactor4: 10000, stockQtyMilli: 10000,
    unitPriceCents: 1000, discountCents: 0, ipiCents: 0, icmsStCents: 0, productCents: 10000, costCents: 10000, lot: null, stockMovementId: "m1",
  }],
});

function previewOf(overrides: Partial<ReturnPreview> = {}): ReturnPreview {
  return {
    receiptId: RECEIPT.id,
    supplierPartyId: FORNECEDOR_A,
    lines: [{ receiptLineId: LINE_ID, productId: PRODUTO_FARINHA, lotId: null, receivedQtyMilli: 10000, alreadyReturnedQtyMilli: 1000, qtyMilli: 2000, availableQtyMilli: 6000, insufficientStock: false, estimatedValueCents: 2000 }],
    previewHash: HASH,
    costVisible: true,
    estimatedValueCents: 2000,
    estimatedCostDifferenceCents: 0,
    finance: { payableDocumentId: "pppppppp-0000-4000-8000-000000000001", financeWired: true, estimatedAbatementCents: 2000, estimatedSupplierCreditCents: 0 },
    fiscalNote: { status: "pendente_fase_futura", available: false, message: "Emissão da nota de devolução de compra chega em fase futura. Emita a nota com o seu contador por enquanto." },
    ...overrides,
  };
}

const RETURNED: PurchaseReturn = {
  id: "rrrrrrrr-0000-4000-8000-000000000001", receiptId: RECEIPT.id, supplierPartyId: FORNECEDOR_A, status: "confirmada", reason: "Avaria", valueCents: 1980, costDifferenceCents: 20,
  payableDocumentId: null, financeOutcome: "abatimento", abatedCents: 1980, supplierCreditCents: 0, lines: [], createdAt: "2026-12-13T10:00:00.000Z", confirmedAt: "2026-12-13T10:00:00.000Z",
} as PurchaseReturn;

async function openPreview(quantity = "2") {
  const panel = await screen.findByRole("dialog", { name: "Devolver mercadoria ao fornecedor" });
  await userEvent.type(await within(panel).findByLabelText("Quantidade a devolver de Farinha de trigo"), quantity);
  await userEvent.click(within(panel).getByRole("button", { name: "Ver prévia da devolução" }));
  return within(panel);
}

describe("ReturnDialog — devolução de compra (F5-F1)", () => {
  beforeEach(() => {
    server = newFake({ receipts: [RECEIPT] });
    server.returnPreview = previewOf();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("a prévia mostra o disponível, o já devolvido, a nota fiscal pendente e manda a quantidade em milésimos", async () => {
    renderPurchases(<ReturnDialog receiptId={RECEIPT.id} onOpenChange={vi.fn()} />);
    const view = await openPreview();
    const section = await view.findByLabelText("Prévia da devolução");
    expect(within(section).getByText("6")).toBeInTheDocument();
    expect(within(section).getByText(/Emissão da nota de devolução de compra chega em fase futura/u)).toBeInTheDocument();
    expect(server.last("POST", /returns\/preview$/u)?.arg).toEqual({ receiptId: RECEIPT.id, lines: [{ receiptLineId: LINE_ID, qtyMilli: 2000 }] });
  });

  it("FIX-REV-B M2: a prévia mostra o aviso do servidor quando a conta não fecha com a devolução", async () => {
    const message = "Quando tudo for devolvido, R$ 26,50 continuam em aberto. Confirme com o fornecedor.";
    server.returnPreview = previewOf({ finance: { ...previewOf().finance, notices: [{ kind: "sobra_em_aberto", cents: 2650, message }] } });
    renderPurchases(<ReturnDialog receiptId={RECEIPT.id} onOpenChange={vi.fn()} />);
    const section = await (await openPreview()).findByLabelText("Prévia da devolução");
    expect(within(section).getByRole("note", { name: "Conta do fornecedor" })).toHaveTextContent(message);
    expect(within(section).getByRole("button", { name: "Confirmar devolução" })).toBeEnabled();
  });

  it("valor derivado aparece como estimado e o resultado mostra o real", async () => {
    server.returnConfirm = { purchaseReturn: RETURNED, replayed: false, fiscalNote: previewOf().fiscalNote };
    renderPurchases(<ReturnDialog receiptId={RECEIPT.id} onOpenChange={vi.fn()} />);
    const view = await openPreview();
    const section = await view.findByLabelText("Prévia da devolução");
    const rows = within(section).getAllByText("estimado");
    expect(rows.length).toBeGreaterThan(0);
    await userEvent.click(within(section).getByRole("button", { name: "Confirmar devolução" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a devolução" });
    expect(within(dialog).getByText(/a devolução confirmada não se desfaz/u)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    const result = await screen.findByLabelText("Resultado da devolução");
    expect(within(result).getByText("Valor que saiu do estoque").closest("div")).toHaveTextContent(/R\$\s*19,80/u);
    expect(within(result).getByText("Conta a pagar").closest("div")).toHaveTextContent("Abatido na conta a pagar");
    expect(within(result).queryByText("estimado")).toBeNull();
    const body = server.last("POST", /\/api\/purchases\/returns$/u)?.arg as { previewHash: string; idempotencyKey: string; lines: unknown[] };
    expect(body.previewHash).toBe(HASH);
    expect(body.lines).toEqual([{ receiptLineId: LINE_ID, qtyMilli: 2000 }]);
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
  });

  it("recebimento que não existe para quem pede: mostra o 404 próprio da prévia", async () => {
    server.failAlways("POST", /returns\/preview$/u, apiError(404, "PURCHASE_RETURN_RECEIPT_NOT_FOUND", "Recebimento não encontrado."));
    renderPurchases(<ReturnDialog receiptId={RECEIPT.id} onOpenChange={vi.fn()} />);
    const view = await openPreview();
    expect(await view.findByText(/Não encontramos este recebimento nesta empresa/u)).toBeInTheDocument();
  });

  it("mercadoria que já saiu do estoque: avisa e não deixa confirmar", async () => {
    server.returnPreview = previewOf({ lines: [{ ...previewOf().lines[0]!, insufficientStock: true, availableQtyMilli: 500 }] });
    renderPurchases(<ReturnDialog receiptId={RECEIPT.id} onOpenChange={vi.fn()} />);
    const view = await openPreview();
    expect(await view.findByText("Sem estoque suficiente: parte já saiu do estoque.")).toBeInTheDocument();
    expect(view.getByRole("button", { name: "Confirmar devolução" })).toBeDisabled();
  });

  it("prévia velha na confirmação: explica e refaz a prévia", async () => {
    renderPurchases(<ReturnDialog receiptId={RECEIPT.id} onOpenChange={vi.fn()} />);
    const view = await openPreview();
    await userEvent.click(await view.findByRole("button", { name: "Confirmar devolução" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a devolução" });
    server.failNext("POST", /\/api\/purchases\/returns$/u, apiError(409, "PURCHASE_RETURN_PREVIEW_STALE", "stale"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    expect(await within(dialog).findByText(/O recebimento ou as devoluções dele mudaram/u)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Ver a prévia de novo" }));
    await waitFor(() => expect(server.count("POST", /returns\/preview$/u)).toBe(2));
  });

  it("comprador não vê Devolver: a prévia vem, a confirmação não", async () => {
    mocks.access.options = { denyActions: [["purchases", "approve"]] };
    renderPurchases(<ReturnDialog receiptId={RECEIPT.id} onOpenChange={vi.fn()} />);
    const view = await openPreview();
    expect(await view.findByText("Só quem tem permissão de aprovar compras confirma a devolução.")).toBeInTheDocument();
    expect(view.queryByRole("button", { name: "Confirmar devolução" })).toBeNull();
  });

  it("perfil sem custo: a prévia não mostra valores", async () => {
    server.returnPreview = previewOf({ costVisible: false, lines: [{ ...previewOf().lines[0]!, estimatedValueCents: undefined }], estimatedValueCents: undefined, finance: { payableDocumentId: null, financeWired: true } });
    renderPurchases(<ReturnDialog receiptId={RECEIPT.id} onOpenChange={vi.fn()} />);
    const view = await openPreview();
    expect(await view.findByText(/O seu perfil não vê custos/u)).toBeInTheDocument();
    expect(view.queryByText("estimado")).toBeNull();
  });

  it("não tem violações de acessibilidade", async () => {
    renderPurchases(<ReturnDialog receiptId={RECEIPT.id} onOpenChange={vi.fn()} />);
    const view = await openPreview();
    await view.findByLabelText("Prévia da devolução");
    await expectNoAxeViolations(document.body);
  });
});

describe("ReturnsList — devoluções confirmadas (F5-F1)", () => {
  beforeEach(() => {
    server = newFake({ receipts: [RECEIPT], returns: [RETURNED] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("mostra o valor efetivo e o efeito na conta a pagar do servidor", async () => {
    renderPurchases(<ReturnsList canReturn onNew={vi.fn()} />);
    const table = await screen.findByRole("table", { name: "Devoluções de compra" });
    expect(within(table).getByText(/R\$\s*19,80/u)).toBeInTheDocument();
    expect(within(table).getByText("Abatido na conta a pagar")).toBeInTheDocument();
  });

  it("comprador (sem aprovar) não vê Nova devolução", async () => {
    renderPurchases(<ReturnsList canReturn={false} onNew={vi.fn()} />);
    await screen.findByRole("table", { name: "Devoluções de compra" });
    expect(screen.queryByRole("button", { name: "Nova devolução" })).toBeNull();
  });

  it("Nova devolução leva a escolher o recebimento confirmado", async () => {
    const onNew = vi.fn();
    renderPurchases(<ReturnsList canReturn onNew={onNew} />);
    await userEvent.click(await screen.findByRole("button", { name: "Nova devolução" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova devolução" });
    await within(dialog).findByRole("option", { name: /Moinho Sul|Fornecedor/u });
    await userEvent.selectOptions(within(dialog).getByLabelText("Recebimento"), RECEIPT.id);
    await userEvent.click(within(dialog).getByRole("button", { name: "Continuar" }));
    expect(onNew).toHaveBeenCalledWith(RECEIPT.id);
  });

  it("sem devoluções: explica o que aparece aqui", async () => {
    server.returns = [];
    renderPurchases(<ReturnsList canReturn onNew={vi.fn()} />);
    expect(await screen.findByText("Nenhuma devolução ainda")).toBeInTheDocument();
  });

  it("390 px vira cartões e não tem violações de acessibilidade", async () => {
    setViewport(390);
    const { container } = renderPurchases(<ReturnsList canReturn onNew={vi.fn()} />);
    const list = await screen.findByRole("list", { name: "Devoluções de compra" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    await expectNoAxeViolations(container);
  });
});
