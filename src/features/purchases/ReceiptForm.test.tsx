import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import type { Receipt, ReceiptPreview } from "./api";
import { ReceiptForm } from "./ReceiptForm";
import { PRODUTO_FARINHA, apiError, fakeApi, installFake, makeLine, makeOrder, makeReceipt, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

const HASH = "c".repeat(64);
const ORDER_LINE = makeLine({ qtyMilli: 10000, purchaseUnit: "UN", conversionFactor4: 10000, unitPriceCents: 1000, lineTotalCents: 10000, receivedQtyMilli: 2000 });
const ORDER = makeOrder({ status: "aprovado", lines: [ORDER_LINE] });

function savedLine(): Receipt["lines"][number] {
  return {
    id: "dddddddd-0000-4000-8000-000000000001", lineNo: 1, orderLineId: ORDER_LINE.id, productId: PRODUTO_FARINHA, qtyMilli: 12000, purchaseUnit: "UN", conversionFactor4: 10000,
    stockQtyMilli: 12000, unitPriceCents: 1000, discountCents: 0, ipiCents: 0, icmsStCents: 0, productCents: 12000, costCents: 12000, lot: null, stockMovementId: null,
  };
}

function previewOf(receipt: Receipt, extra: Partial<ReceiptPreview> = {}): ReceiptPreview {
  return {
    receipt,
    stockEffects: [{ lineId: "dddddddd-0000-4000-8000-000000000001", productId: PRODUTO_FARINHA, qtyMilli: 12000, valueCents: 12000, estimatedAverageCost: "11.0000" }],
    previewHash: HASH,
    costVisible: true,
    pendingDivergenceIds: [],
    canAcceptDivergences: true,
    ...extra,
  };
}

const DIVERGENCIA = { id: "eeeeeeee-0000-4000-8000-000000000001", kind: "quantidade_a_mais" as const, lineId: "dddddddd-0000-4000-8000-000000000001", expected: "8.000", received: "12.000", blocking: true };

function setup(receipt: Receipt, preview?: ReceiptPreview) {
  server.orders = [ORDER];
  server.receipts = [receipt];
  server.receiptPreview = preview ?? previewOf(receipt);
  return renderPurchases(<ReceiptForm receiptId={receipt.id} onOpenChange={vi.fn()} />);
}

async function openPreview() {
  await userEvent.click(await screen.findByRole("button", { name: "Ver prévia da entrada" }));
  return screen.findByLabelText("Prévia da entrada no estoque");
}

describe("ReceiptForm — conferência, divergências e entrada no estoque (F5-F1)", () => {
  beforeEach(() => {
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("mostra o pedido, o já recebido e deixa digitar o que chegou agora", async () => {
    setup(makeReceipt({ purchaseOrderId: ORDER.id, status: "rascunho" }));
    const table = await screen.findByRole("table", { name: "Conferência dos itens" });
    expect(within(table).getByText("10 UN")).toBeInTheDocument();
    expect(within(table).getByText("2 UN")).toBeInTheDocument();
    await userEvent.type(await within(table).findByLabelText("Quantidade recebida de Farinha de trigo"), "3");
    await userEvent.click(screen.getByRole("button", { name: "Salvar conferência" }));
    await waitFor(() => expect(server.count("PUT", /\/lines$/u)).toBe(1));
    const body = server.last("PUT", /\/lines$/u)?.arg as { expectedVersion: number; lines: Array<Record<string, unknown>> };
    expect(body.expectedVersion).toBe(1);
    expect(body.lines[0]).toMatchObject({ orderLineId: ORDER_LINE.id, productId: PRODUTO_FARINHA, qtyMilli: 3000, unitPriceCents: 1000, conversionFactor4: 10000 });
  });

  // F5-J2-FIX: o e2e achou o estoquista (perfil pronto sem o cadastro de produtos) conferindo um recebimento em que TODO item se
  // chamava "Produto" — com dois itens não dá para saber qual quantidade é de qual. O nome vem do próprio item do pedido.
  it("sem ver o cadastro de produtos (estoquista), a conferência usa o nome do item do pedido", async () => {
    mocks.access.options = { deny: ["products", "suppliers"] };
    setup(makeReceipt({ purchaseOrderId: ORDER.id, status: "rascunho" }));
    const table = await screen.findByRole("table", { name: "Conferência dos itens" });
    expect(await within(table).findByLabelText("Quantidade recebida de Farinha de trigo")).toBeInTheDocument();
    expect(within(table).getByText("Farinha de trigo")).toBeInTheDocument();
    // "Produto" fica só no cabeçalho da coluna, nunca como nome de item.
    expect(within(table).queryByRole("cell", { name: "Produto" })).toBeNull();
  });

  // F5-J2D (triagem T3): o atalho não pode adivinhar o texto de fallback do hook. Um produto do cadastro que se chama mesmo
  // "Produto" fica com o nome do cadastro (não troca pela descrição da linha do pedido).
  it("produto do cadastro chamado \"Produto\" mantém o nome do cadastro", async () => {
    const fallback = mockedApi.get.getMockImplementation()!;
    mockedApi.get.mockImplementation((path: string, arg?: unknown) => {
      if (path !== "/api/catalog/items") return fallback(path, arg);
      const item = { id: PRODUTO_FARINHA, type: "produto", format: "simples", name: "Produto", sku: "PRD", unit: "UN", salePriceCents: 0, fiscal: {}, variants: [], kit: null, active: true, ownerId: "u" };
      return Promise.resolve({ success: true, data: { items: [item], total: 1, page: 1, pageSize: 200 } });
    });
    setup(makeReceipt({ purchaseOrderId: ORDER.id, status: "rascunho" }));
    const table = await screen.findByRole("table", { name: "Conferência dos itens" });
    expect(await within(table).findByLabelText("Quantidade recebida de Produto")).toBeInTheDocument();
    expect(within(table).queryByText("Farinha de trigo")).toBeNull();
  });

  it("G-03: editar depois da prévia desliga a prévia e a confirmação até salvar de novo", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()] });
    setup(receipt);
    const preview = await openPreview();
    expect(within(preview).getByRole("button", { name: "Confirmar entrada no estoque" })).toBeEnabled();
    const qty = screen.getByLabelText("Quantidade recebida de Farinha de trigo");
    await userEvent.clear(qty);
    await userEvent.type(qty, "20");
    expect(screen.queryByLabelText("Prévia da entrada no estoque")).toBeNull();
    expect(screen.queryByRole("button", { name: "Confirmar entrada no estoque" })).toBeNull();
    expect(screen.getByRole("button", { name: "Ver prévia da entrada" })).toBeDisabled();
    expect(screen.getByText("Salve a conferência para ver a prévia.")).toBeInTheDocument();
    expect(server.count("POST", /\/confirm$/u)).toBe(0);
    // Salvar liga a prévia de novo, já sobre o que foi salvo.
    await userEvent.click(screen.getByRole("button", { name: "Salvar conferência" }));
    await waitFor(() => expect(server.count("PUT", /\/lines$/u)).toBe(1));
    expect((server.last("PUT", /\/lines$/u)?.arg as { lines: Array<{ qtyMilli: number }> }).lines[0]?.qtyMilli).toBe(20000);
    expect(await screen.findByLabelText("Prévia da entrada no estoque")).toBeInTheDocument();
  });

  it("G-03: mudar uma despesa da nota também pede salvar antes de confirmar", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()] });
    setup(receipt);
    await openPreview();
    await userEvent.type(screen.getByLabelText("Frete"), "5");
    expect(screen.queryByRole("button", { name: "Confirmar entrada no estoque" })).toBeNull();
  });

  it("G-03: o diálogo de confirmação mostra a quantidade que entra de cada produto", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()] });
    setup(receipt);
    const preview = await openPreview();
    await userEvent.click(within(preview).getByRole("button", { name: "Confirmar entrada no estoque" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada no estoque" });
    expect(within(dialog).getByText("Farinha de trigo: entram 12 UN")).toBeInTheDocument();
  });

  it("divergência sem aceite bloqueia Confirmar", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()], divergences: [DIVERGENCIA] });
    setup(receipt, previewOf(receipt, { pendingDivergenceIds: [DIVERGENCIA.id] }));
    const preview = await openPreview();
    const confirm = within(preview).getByRole("button", { name: "Confirmar entrada no estoque" });
    expect(confirm).toBeDisabled();
    expect(await within(preview).findByText("Quantidade a mais que o pedido — Farinha de trigo")).toBeInTheDocument();
    expect(within(preview).getByText("Esperado 8 · Recebido 12")).toBeInTheDocument();
    await userEvent.click(within(preview).getByRole("checkbox", { name: "Aceitar esta divergência" }));
    expect(confirm).toBeEnabled();
  });

  it("quem não pode aceitar divergência vê o motivo e continua bloqueado", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()], divergences: [DIVERGENCIA] });
    setup(receipt, previewOf(receipt, { pendingDivergenceIds: [DIVERGENCIA.id], canAcceptDivergences: false }));
    const preview = await openPreview();
    expect(within(preview).getByText("Precisa do aceite de alguém com permissão de aprovar compras.")).toBeInTheDocument();
    expect(within(preview).getByRole("button", { name: "Confirmar entrada no estoque" })).toBeDisabled();
  });

  it("valor derivado aparece como estimado e o resultado mostra o real", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()] });
    setup(receipt);
    server.receiptConfirm = {
      receipt: { ...receipt, status: "confirmado", payableDocumentId: "ffffffff-0000-4000-8000-000000000001" },
      movements: [{ lineId: savedLine().id, movementId: "99999999-0000-4000-8000-000000000001", productId: PRODUTO_FARINHA, lotId: null, qtyMilli: 12000, valueCents: 12000, averageUnitCost: "11.5000" }],
      orderStatus: "parcialmente_recebido",
      replayed: false,
    };
    const preview = await openPreview();
    const avg = within(preview).getByText(/R\$ 11,0000/u);
    expect(avg.textContent).toContain("estimado");
    await userEvent.click(within(preview).getByRole("button", { name: "Confirmar entrada no estoque" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada no estoque" });
    expect(within(dialog).getByText(/Para desfazer: só pela devolução de compra/u)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    const result = await screen.findByLabelText("Resultado da entrada");
    expect(within(result).getByText(/R\$ 11,5000/u)).toBeInTheDocument();
    expect(within(result).queryByText("estimado")).toBeNull();
    await waitFor(() => expect(server.count("POST", /\/confirm$/u)).toBe(1));
    const body = server.last("POST", /\/confirm$/u)?.arg as { previewHash: string; idempotencyKey: string; acceptedDivergenceIds: string[] };
    expect(body.previewHash).toBe(HASH);
    expect(body.acceptedDivergenceIds).toEqual([]);
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
  });

  it("confirmar com divergência aceita envia o id aceito", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()], divergences: [DIVERGENCIA] });
    setup(receipt, previewOf(receipt, { pendingDivergenceIds: [DIVERGENCIA.id] }));
    server.receiptConfirm = { receipt: { ...receipt, status: "confirmado" }, movements: [], orderStatus: "recebido", replayed: false };
    const preview = await openPreview();
    await userEvent.click(within(preview).getByRole("checkbox", { name: "Aceitar esta divergência" }));
    await userEvent.click(within(preview).getByRole("button", { name: "Confirmar entrada no estoque" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada no estoque" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(server.count("POST", /\/confirm$/u)).toBe(1));
    expect((server.last("POST", /\/confirm$/u)?.arg as { acceptedDivergenceIds: string[] }).acceptedDivergenceIds).toEqual([DIVERGENCIA.id]);
  });

  it("prévia velha: explica e deixa ver a prévia de novo", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()] });
    setup(receipt);
    server.failNext("POST", /\/confirm$/u, apiError(409, "PURCHASE_RECEIPT_PREVIEW_STALE", "stale"));
    const preview = await openPreview();
    await userEvent.click(within(preview).getByRole("button", { name: "Confirmar entrada no estoque" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada no estoque" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    expect(await within(dialog).findByText(/O recebimento mudou depois da prévia/u)).toBeInTheDocument();
    const before = server.count("GET", /\/preview$/u);
    await userEvent.click(within(dialog).getByRole("button", { name: "Ver a prévia de novo" }));
    await waitFor(() => expect(server.count("GET", /\/preview$/u)).toBeGreaterThan(before));
  });

  // FIX-O11A (REQ-F5-011, caminho inverso): a nota do fornecedor já virou conta pela tela de notas recebidas (F4). O servidor
  // recusa o confirm (seria a segunda conta) e a tela leva ao vínculo: "confirmar e ligar" usa a conta da nota.
  const NOTE = "abababab-0000-4000-8000-000000000001";
  const openNoteError = () => apiError(409, "PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE", "nota com conta", {
    receiptId: "x", openNotes: [{ id: NOTE, accessKey: "35261211222333000181550010000000011000000011", issuedAt: "2026-12-08T12:00:00.000Z",
      payableDocumentId: "ffffffff-0000-4000-8000-0000000000f4", totalCents: 12000 }],
  });

  it("FIX-O11A: nota com conta da F4 → o confirm recusa e a tela leva a confirmar e ligar à nota (sem segunda conta)", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()] });
    setup(receipt);
    server.failNext("POST", /\/confirm$/u, openNoteError());
    const preview = await openPreview();
    await userEvent.click(within(preview).getByRole("button", { name: "Confirmar entrada no estoque" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada no estoque" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    const panel = await within(dialog).findByRole("region", { name: "Nota com conta a pagar já lançada" });
    expect(within(panel).getByText(/criaria uma segunda conta/u)).toBeInTheDocument();
    const notes = within(panel).getByRole("list", { name: "Notas deste fornecedor com conta a pagar" });
    expect(within(notes).getByText(/emitida em 08\/12\/2026/u)).toBeInTheDocument();
    expect(within(notes).getByText(/R\$\s?120,00/u)).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: "Confirmar e ligar a esta nota" }));
    await waitFor(() => expect(server.count("POST", /receipt-note-links$/u)).toBe(1));
    expect(server.last("POST", /receipt-note-links$/u)?.arg).toMatchObject({
      receiptId: receipt.id, receivedDocumentId: NOTE, confirm: { previewHash: HASH, acceptedDivergenceIds: [] },
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Confirmar a entrada no estoque" })).toBeNull());
    expect(server.count("POST", /\/confirm$/u)).toBe(1);
  });

  it("FIX-O11A: \"é outra compra\" registra a decisão (motivo) para a nota e este recebimento; depois confirma de novo (segundo POST de confirm)", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()] });
    setup(receipt);
    server.failNext("POST", /\/confirm$/u, openNoteError());
    const preview = await openPreview();
    await userEvent.click(within(preview).getByRole("button", { name: "Confirmar entrada no estoque" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada no estoque" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    const panel = await within(dialog).findByRole("region", { name: "Nota com conta a pagar já lançada" });
    await userEvent.click(within(panel).getByRole("button", { name: "É outra compra" }));
    const reason = await screen.findByRole("dialog", { name: "Registrar que este recebimento é de outra compra" });
    await userEvent.type(within(reason).getByRole("textbox"), "Nota da compra de janeiro, não desta mercadoria.");
    await userEvent.click(within(reason).getByRole("button", { name: "Registrar" }));
    await waitFor(() => expect(server.count("POST", /receipt-note-dismissals$/u)).toBe(1));
    expect(server.last("POST", /receipt-note-dismissals$/u)?.arg).toMatchObject({ receivedDocumentId: NOTE, receiptIds: [receipt.id] });
    await waitFor(() => expect(within(dialog).queryByRole("region", { name: "Nota com conta a pagar já lançada" })).toBeNull());
    // FIX-O12E (T-O11-10 c): depois do registro, confirmar de novo vai ao POST de confirm (sem erro desta vez).
    expect(server.count("POST", /\/confirm$/u)).toBe(1);
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(server.count("POST", /\/confirm$/u)).toBe(2));
    expect(within(dialog).queryByRole("region", { name: "Nota com conta a pagar já lançada" })).toBeNull();
  });

  it("FIX-O12E: nota sem total (perfil sem custo ou total inválido) não mostra valor na lista", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()] });
    setup(receipt);
    server.failNext("POST", /\/confirm$/u, apiError(409, "PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE", "nota com conta", {
      receiptId: "x", openNotes: [{ id: NOTE, accessKey: "35261211222333000181550010000000011000000011", issuedAt: "2026-12-08T12:00:00.000Z",
        payableDocumentId: "ffffffff-0000-4000-8000-0000000000f4", totalCents: null }],
    }));
    const preview = await openPreview();
    await userEvent.click(within(preview).getByRole("button", { name: "Confirmar entrada no estoque" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada no estoque" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    const panel = await within(dialog).findByRole("region", { name: "Nota com conta a pagar já lançada" });
    const notes = within(panel).getByRole("list", { name: "Notas deste fornecedor com conta a pagar" });
    expect(within(notes).getByText(/emitida em 08\/12\/2026/u)).toBeInTheDocument();
    expect(within(notes).queryByText(/R\$/u)).toBeNull();
  });

  // JUNCAO-O13 (FIX-O13A, R2-M-01 na tela): a nota do fornecedor já entrou por XML depois que este recebimento manual foi aberto.
  // O servidor recusa o confirm (entrada e conta em dobro) e a tela mostra as notas com as duas saídas.
  const ENTERED = "acacacac-0000-4000-8000-000000000001";
  const enteredError = (totalCents: number | null = 12000) => apiError(409, "PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED", "nota já entrou", {
    receiptId: "x", enteredNotes: [{ id: ENTERED, accessKey: "35261211222333000181550010000000012000000012", issuedAt: "2026-12-09T12:00:00.000Z", enteredBy: "entrada_xml",
      receiptId: "bcbcbcbc-0000-4000-8000-000000000001", purchaseOrderId: null, totalCents }],
    cancelPath: "/api/purchases/receipts/x/cancel", dismissPath: "/api/purchases/receipt-note-dismissals",
  });

  async function confirmUntilEnteredPanel(receipt: Receipt, error = enteredError()) {
    setup(receipt);
    server.failNext("POST", /\/confirm$/u, error);
    const preview = await openPreview();
    await userEvent.click(within(preview).getByRole("button", { name: "Confirmar entrada no estoque" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada no estoque" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    const panel = await within(dialog).findByRole("region", { name: "Nota já entrou por XML" });
    return { dialog, panel };
  }

  it("FIX-O13A: nota que já entrou por XML → o confirm recusa e a tela mostra as notas (pt-BR) com cancelar e \"é outra compra\"", async () => {
    const receipt = makeReceipt({ lines: [savedLine()] });
    const { panel } = await confirmUntilEnteredPanel(receipt);
    expect(within(panel).getByText(/entrada e conta em dobro/u)).toBeInTheDocument();
    const notes = within(panel).getByRole("list", { name: "Notas deste fornecedor que já entraram por XML" });
    expect(within(notes).getByText(/…012000000012/u)).toBeInTheDocument();
    expect(within(notes).getByText(/emitida em 09\/12\/2026/u)).toBeInTheDocument();
    expect(within(notes).getByText(/R\$\s?120,00/u)).toBeInTheDocument();
    expect(within(notes).getByText(/sem pedido/u)).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Cancelar recebimento" })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "É outra compra" })).toBeInTheDocument();
    // O painel genérico de erro não aparece junto (a tela explica o caso).
    expect(screen.queryByRole("region", { name: "Nota com conta a pagar já lançada" })).toBeNull();
    await expectNoAxeViolations(panel);
  });

  it("FIX-O13A: \"cancelar recebimento\" pede o motivo, cancela este recebimento e fecha", async () => {
    const receipt = makeReceipt({ lines: [savedLine()] });
    const onOpenChange = vi.fn();
    server.orders = [ORDER];
    server.receipts = [receipt];
    server.receiptPreview = previewOf(receipt);
    renderPurchases(<ReceiptForm receiptId={receipt.id} onOpenChange={onOpenChange} />);
    server.failNext("POST", /\/confirm$/u, enteredError());
    const preview = await openPreview();
    await userEvent.click(within(preview).getByRole("button", { name: "Confirmar entrada no estoque" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada no estoque" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    const panel = await within(dialog).findByRole("region", { name: "Nota já entrou por XML" });
    await userEvent.click(within(panel).getByRole("button", { name: "Cancelar recebimento" }));
    const reason = await screen.findByRole("dialog", { name: "Cancelar este recebimento" });
    await userEvent.type(within(reason).getByRole("textbox"), "A mercadoria é a da nota que entrou por XML.");
    await userEvent.click(within(reason).getByRole("button", { name: "Cancelar recebimento" }));
    await waitFor(() => expect(server.count("POST", /\/cancel$/u)).toBe(1));
    expect(server.last("POST", /\/cancel$/u)?.arg).toMatchObject({ reason: "A mercadoria é a da nota que entrou por XML." });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(server.count("POST", /receipt-note-dismissals$/u)).toBe(0);
  });

  it("FIX-O13A: \"é outra compra\" registra a decisão para a nota e este recebimento; depois confirma de novo", async () => {
    const receipt = makeReceipt({ lines: [savedLine()] });
    const { dialog, panel } = await confirmUntilEnteredPanel(receipt);
    await userEvent.click(within(panel).getByRole("button", { name: "É outra compra" }));
    const reason = await screen.findByRole("dialog", { name: "Registrar que este recebimento é de outra compra" });
    await userEvent.type(within(reason).getByRole("textbox"), "Outra compra do mesmo fornecedor, nota diferente.");
    await userEvent.click(within(reason).getByRole("button", { name: "Registrar" }));
    await waitFor(() => expect(server.count("POST", /receipt-note-dismissals$/u)).toBe(1));
    expect(server.last("POST", /receipt-note-dismissals$/u)?.arg).toMatchObject({ receivedDocumentId: ENTERED, receiptIds: [receipt.id] });
    await waitFor(() => expect(within(dialog).queryByRole("region", { name: "Nota já entrou por XML" })).toBeNull());
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(server.count("POST", /\/confirm$/u)).toBe(2));
    expect(server.count("POST", /\/cancel$/u)).toBe(0);
  });

  it("FIX-O13A: sem purchases.approve não há \"é outra compra\" (só cancelar, com o aviso de quem resolve) e nota sem total não mostra valor",async () => {
    mocks.access.options = { denyActions: [["purchases", "approve"]] };
    const receipt = makeReceipt({ lines: [savedLine()] });
    const first = await confirmUntilEnteredPanel(receipt, enteredError(null));
    expect(within(first.panel).queryByRole("button", { name: "É outra compra" })).toBeNull();
    expect(within(first.panel).getByRole("button", { name: "Cancelar recebimento" })).toBeInTheDocument();
    expect(within(first.panel).getByText(/peça a quem aprova compras para registrar/u)).toBeInTheDocument();
    // Total inválido/omitido (perfil sem custo): a nota aparece sem valor.
    expect(within(first.panel).queryByText(/R\$/u)).toBeNull();
  });

  it("FIX-O13A: perfil sem excluir e sem aprovar recebe só a explicação", async () => {
    mocks.access.options = { denyActions: [["purchases", "approve"], ["purchases", "delete"]] };
    const receipt = makeReceipt({ lines: [savedLine()] });
    const { panel } = await confirmUntilEnteredPanel(receipt);
    expect(within(panel).queryByRole("button", { name: "É outra compra" })).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Cancelar recebimento" })).toBeNull();
    expect(within(panel).getByText(/O seu perfil não cancela este recebimento nem registra outra compra/u)).toBeInTheDocument();
  });

  it("perfil sem custo: a prévia não mostra custo nem custo médio", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()] });
    setup(receipt, previewOf(receipt, { costVisible: false, stockEffects: [{ lineId: savedLine().id, productId: PRODUTO_FARINHA, qtyMilli: 12000 }] }));
    const preview = await openPreview();
    expect(within(preview).queryByText(/Custo médio depois/u)).toBeNull();
    expect(within(preview).getByText(/O seu perfil não vê custos/u)).toBeInTheDocument();
  });

  it("recebimento confirmado: mostra os itens e a saída para devolução só a quem aprova", async () => {
    const receipt = makeReceipt({ status: "confirmado", confirmedAt: "2026-12-12T10:00:00.000Z", lines: [savedLine()], totalCostCents: 12000 });
    server.receipts = [receipt];
    const onReturn = vi.fn();
    renderPurchases(<ReceiptForm receiptId={receipt.id} onOpenChange={vi.fn()} onReturn={onReturn} />);
    await userEvent.click(await screen.findByRole("button", { name: "Devolver mercadoria ao fornecedor" }));
    expect(onReturn).toHaveBeenCalledWith(expect.objectContaining({ id: receipt.id }));
  });

  it("comprador não vê Devolver no recebimento confirmado", async () => {
    mocks.access.options = { denyActions: [["purchases", "approve"]] };
    const receipt = makeReceipt({ status: "confirmado", confirmedAt: "2026-12-12T10:00:00.000Z", lines: [savedLine()] });
    server.receipts = [receipt];
    renderPurchases(<ReceiptForm receiptId={receipt.id} onOpenChange={vi.fn()} onReturn={vi.fn()} />);
    await screen.findByRole("table", { name: "Itens recebidos" });
    expect(screen.queryByRole("button", { name: "Devolver mercadoria ao fornecedor" })).toBeNull();
  });

  it("390 px: a conferência vira cartões", async () => {
    setViewport(390);
    setup(makeReceipt({ purchaseOrderId: ORDER.id, status: "rascunho" }));
    const list = await screen.findByRole("list", { name: "Conferência dos itens" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });

  it("não tem violações de acessibilidade", async () => {
    const receipt = makeReceipt({ purchaseOrderId: ORDER.id, lines: [savedLine()], divergences: [DIVERGENCIA] });
    setup(receipt, previewOf(receipt, { pendingDivergenceIds: [DIVERGENCIA.id] }));
    await openPreview();
    await expectNoAxeViolations(document.body);
  });
});
