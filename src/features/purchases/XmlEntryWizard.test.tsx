import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import type { XmlEntryPreview, XmlPreviewLine } from "./api";
import { XmlEntryWizard } from "./XmlEntryWizard";
import { DEPOSITO, PRODUTO_ACUCAR, PRODUTO_FARINHA, apiError, fakeApi, installFake, makeReceipt, makeReceivedNote, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

const HASH = "d".repeat(64);
const NOTE = makeReceivedNote();

function line(overrides: Partial<XmlPreviewLine> = {}): XmlPreviewLine {
  return {
    xmlItem: 1, lotIndex: 0, lineId: "lllllll1", supplierCode: "FAR-25", gtin: "7891234567895", name: "FARINHA DE TRIGO 1KG CX C/12",
    commercialUnit: "CX", purchaseUnit: "CX", qtyMilli: 2000,
    suggestion: { productId: PRODUTO_FARINHA, orderLineId: null, conversionFactor4: 120000, reason: "gtin" },
    chosen: { productId: PRODUTO_FARINHA, orderLineId: null, conversionFactor4: 120000 },
    qtyStockMilli: 24000, lot: null, lotMissing: false, costCents: 24000, estimatedAverageCost: "11.0000",
    ...overrides,
  };
}

function preview(overrides: Partial<XmlEntryPreview> = {}): XmlEntryPreview {
  return {
    document: { id: NOTE.id, accessKey: NOTE.accessKey, emitterCnpj: NOTE.issuerCnpj, emitterName: NOTE.issuerName, environment: "producao" },
    supplier: { partyId: "aaaaaaaa-0000-4000-8000-00000000000a", name: "Moinho Sul" },
    purchaseOrderId: null,
    locationId: DEPOSITO,
    receiptId: "rrrrrrrr-0000-4000-8000-000000000001",
    lines: [line()],
    totals: { goodsCents: 24000, totalCostCents: 24000 },
    unmatchedItems: [],
    divergences: [],
    pendingDivergenceIds: [],
    canAcceptDivergences: true,
    payable: { existingDocumentId: null, willCreate: true },
    costVisible: true,
    readyToConfirm: true,
    previewHash: HASH,
    ...overrides,
  };
}

function renderWizard(note = NOTE, props: Partial<Parameters<typeof XmlEntryWizard>[0]> = {}) {
  return renderPurchases(<XmlEntryWizard note={note} onOpenChange={vi.fn()} {...props} />);
}

async function goToItems() {
  const panel = await screen.findByRole("dialog", { name: "Dar entrada pela nota do fornecedor" });
  await within(panel).findByRole("option", { name: "Depósito Central" });
  await userEvent.selectOptions(within(panel).getByLabelText("Depósito que vai receber"), DEPOSITO);
  await userEvent.click(within(panel).getByRole("button", { name: "Continuar" }));
  return panel;
}

describe("XmlEntryWizard — entrada de compra pela nota do fornecedor (F5-F1)", () => {
  beforeEach(() => {
    server = newFake({ receipts: [makeReceipt()] });
    server.xmlPreview = preview();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("entrada por XML mostra o motivo da sugestão e o fator CX→UN", async () => {
    renderWizard();
    const panel = await goToItems();
    const items = await within(panel).findByRole("list", { name: "Itens da nota" });
    expect(within(items).getByText("Código de barras (GTIN)")).toBeInTheDocument();
    expect(within(items).getByText("FARINHA DE TRIGO 1KG CX C/12")).toBeInTheDocument();
    expect(await within(items).findByText("CX = 12 UN")).toBeInTheDocument();
    expect(within(items).getByLabelText("Fator de conversão do item 1")).toHaveValue("12");
  });

  it("nota de 2027 (FIX-CUSTO-2027): mostra o valor a pagar com CBS e IBS e só confirma depois de marcar o ponto conferido", async () => {
    server.xmlPreview = preview({
      reform: {
        treatment: "credito_a_confirmar", message: "CBS e IBS são cobrados por fora e ficam fora do custo.", amountDue: { cents: 108610, source: "calculado" },
        totals: { cbsCents: 8528, ibsCents: 82, monophasicCents: 0, selectiveCents: 0, addedToCostCents: 0, creditToConfirmCents: 8610 },
        reviews: [
          { id: "TOTAL_CALCULADO", code: "TOTAL_CALCULADO", blocking: false, xmlItem: null, message: "O valor a pagar foi calculado." },
          { id: "TRANSICAO_ART_408:1", code: "TRANSICAO_ART_408", blocking: true, xmlItem: 1, message: "Item ainda tributado por PIS e COFINS." },
        ],
        pendingReviewIds: ["TRANSICAO_ART_408:1"],
      },
    });
    const { container } = renderWizard();
    const panel = await goToItems();
    await userEvent.click(await within(panel).findByRole("button", { name: "Ver o efeito no estoque" }));
    const taxes = await within(panel).findByRole("region", { name: "CBS, IBS e Imposto Seletivo da nota" });
    expect(within(taxes).getByText(/Valor a pagar ao fornecedor: R\$\s1\.086,10 \(calculado: confira\)/u)).toBeInTheDocument();
    expect(within(taxes).getByText("Crédito a confirmar (ainda não disponível)")).toBeInTheDocument();
    expect(within(taxes).getAllByRole("checkbox")).toHaveLength(1);
    const confirm = within(panel).getByRole("button", { name: "Confirmar entrada no estoque" });
    expect(confirm).toBeDisabled();
    await expectNoAxeViolations(container);
    await userEvent.click(within(taxes).getByRole("checkbox", { name: "Conferi este ponto do item 1" }));
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada da nota" });
    expect(within(dialog).getByText(/a conta a pagar será de R\$\s1\.086,10/u)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith("/api/purchases/xml-entries", expect.objectContaining({ acceptedReviewIds: ["TRANSICAO_ART_408:1"] }), expect.anything()));
  });

  it("compra para uso da empresa: a pessoa marca o item, a prévia é refeita com a marca e o aviso do servidor aparece nos dois passos", async () => {
    server.xmlPreview = preview({ lines: [line({ recoverableCredits: { totalCents: 9250 } })] });
    renderWizard();
    const panel = await goToItems();
    const box = await within(panel).findByRole("checkbox", { name: /uso da empresa/u });
    server.xmlPreview = preview({ lines: [line({ recoverableCredits: { totalCents: 0 }, creditNote: { reason: "uso_proprio", message: "Compra para uso da empresa: sem crédito automático." } })] });
    await userEvent.click(box);
    expect(await within(panel).findByText(/sem crédito automático/u)).toBeInTheDocument();
    expect(server.last("POST", /preview/u)?.arg).toMatchObject({ choices: [{ xmlItem: 1, ownUse: true }] });
    expect(within(panel).getByRole("checkbox", { name: /uso da empresa/u })).toBeChecked();
    await userEvent.click(within(panel).getByRole("button", { name: "Ver o efeito no estoque" }));
    expect(within(await within(panel).findByRole("region", { name: "Itens sem crédito de imposto" })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("empresa sem crédito de imposto: não pergunta se é para uso da empresa", async () => {
    renderWizard();
    const panel = await goToItems();
    await within(panel).findByRole("list", { name: "Itens da nota" });
    expect(within(panel).queryByRole("checkbox", { name: /uso da empresa/u })).toBeNull();
  });

  it("item sem sugestão pede o produto e bloqueia o passo seguinte", async () => {
    server.xmlPreview = preview({
      lines: [line({ suggestion: { productId: null, orderLineId: null, conversionFactor4: 10000, reason: "nenhum" }, chosen: { productId: null, orderLineId: null, conversionFactor4: 10000 }, qtyStockMilli: 2000 })],
      unmatchedItems: [1],
      readyToConfirm: false,
    });
    renderWizard();
    const panel = await goToItems();
    await within(panel).findByText("Sem sugestão: escolha o produto");
    expect(within(panel).getByText("Falta escolher o produto de 1 item da nota.")).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Ver o efeito no estoque" })).toBeDisabled();
  });

  it("escolher o produto e o fator pede a prévia de novo com a escolha", async () => {
    server.xmlPreview = preview({ lines: [line({ chosen: { productId: null, orderLineId: null, conversionFactor4: 10000 }, suggestion: { productId: null, orderLineId: null, conversionFactor4: 10000, reason: "nenhum" } })], unmatchedItems: [1], readyToConfirm: false });
    renderWizard();
    const panel = await goToItems();
    await within(panel).findByText("Sem sugestão: escolha o produto");
    await within(panel).findByRole("option", { name: "Farinha de trigo" });
    await userEvent.selectOptions(within(panel).getByLabelText("Produto do item 1"), PRODUTO_FARINHA);
    await waitFor(() => expect(server.count("POST", /xml-entries\/preview$/u)).toBe(2));
    expect(server.last("POST", /xml-entries\/preview$/u)?.arg).toMatchObject({ choices: [{ xmlItem: 1, productId: PRODUTO_FARINHA, conversionFactor4: 10000 }] });
    const factor = await within(panel).findByLabelText("Fator de conversão do item 1");
    await userEvent.clear(factor);
    await userEvent.type(factor, "12");
    await userEvent.tab();
    await waitFor(() => expect(server.count("POST", /xml-entries\/preview$/u)).toBe(3));
    expect(server.last("POST", /xml-entries\/preview$/u)?.arg).toMatchObject({ choices: [{ xmlItem: 1, productId: PRODUTO_FARINHA, conversionFactor4: 120000 }] });
  });

  it("G-02: fator digitado antes de escolher o produto não se perde e o campo mostra o que vai no corpo", async () => {
    server.xmlPreview = preview({ lines: [line({ chosen: { productId: null, orderLineId: null, conversionFactor4: 10000 }, suggestion: { productId: null, orderLineId: null, conversionFactor4: 10000, reason: "nenhum" } })], unmatchedItems: [1], readyToConfirm: false });
    renderWizard();
    const panel = await goToItems();
    await within(panel).findByText("Sem sugestão: escolha o produto");
    await within(panel).findByRole("option", { name: "Farinha de trigo" });
    const factor = within(panel).getByLabelText("Fator de conversão do item 1");
    await userEvent.clear(factor);
    await userEvent.type(factor, "12");
    await userEvent.tab();
    await userEvent.selectOptions(within(panel).getByLabelText("Produto do item 1"), PRODUTO_FARINHA);
    await waitFor(() => expect(server.count("POST", /xml-entries\/preview$/u)).toBe(2));
    expect(server.last("POST", /xml-entries\/preview$/u)?.arg).toMatchObject({ choices: [{ xmlItem: 1, productId: PRODUTO_FARINHA, conversionFactor4: 120000 }] });
    expect(within(panel).getByLabelText("Fator de conversão do item 1")).toHaveValue("12");
  });

  it("G-02: quando a prévia nova traz outro fator para um item não mexido, o campo acompanha", async () => {
    const outro = line({ xmlItem: 2, lineId: "lllllll2", name: "AÇÚCAR 1KG SINTETICO", chosen: { productId: null, orderLineId: null, conversionFactor4: 10000 }, suggestion: { productId: null, orderLineId: null, conversionFactor4: 10000, reason: "nenhum" } });
    server.xmlPreview = preview({ lines: [line({ chosen: { productId: PRODUTO_FARINHA, orderLineId: null, conversionFactor4: 10000 } }), outro], unmatchedItems: [2], readyToConfirm: false });
    renderWizard();
    const panel = await goToItems();
    expect(await within(panel).findByLabelText("Fator de conversão do item 1")).toHaveValue("1");
    // Escolher o produto do item 2 pede a prévia de novo; o servidor devolve o item 1 com o pedido casado (CX com 6).
    server.xmlPreview = preview({ lines: [line({ chosen: { productId: PRODUTO_FARINHA, orderLineId: null, conversionFactor4: 60000 } }), { ...outro, chosen: { productId: PRODUTO_ACUCAR, orderLineId: null, conversionFactor4: 10000 } }] });
    await within(panel).findAllByRole("option", { name: "Açúcar refinado" });
    await userEvent.selectOptions(within(panel).getByLabelText("Produto do item 2"), PRODUTO_ACUCAR);
    await waitFor(() => expect(within(panel).getByLabelText("Fator de conversão do item 1")).toHaveValue("6"));
  });

  it("prévia diz que a conta a pagar já existe", async () => {
    server.xmlPreview = preview({ payable: { existingDocumentId: "pppppppp-0000-4000-8000-000000000001", willCreate: false } });
    renderWizard();
    const panel = await goToItems();
    await userEvent.click(await within(panel).findByRole("button", { name: "Ver o efeito no estoque" }));
    const section = await within(panel).findByLabelText("Prévia da entrada");
    expect(within(section).getByText(/A conta a pagar desta nota já existe/u)).toBeInTheDocument();
    expect(within(section).getByText(/nenhuma outra será criada/u)).toBeInTheDocument();
  });

  // JUNCAO-O13 (sugestão (b) da R2-M-01): o servidor avisa na prévia os recebimentos manuais ainda abertos do fornecedor.
  it("JUNCAO-O13: a prévia avisa o recebimento manual aberto do fornecedor (o servidor manda; a tela só mostra) e não bloqueia", async () => {
    server.xmlPreview = preview({
      manualReceiptsInReview: [
        { id: "cdcdcdcd-0000-4000-8000-000000000001", status: "em_conferencia", openedAt: "2026-12-05T09:00:00.000Z", purchaseOrderId: null },
        { id: "cdcdcdcd-0000-4000-8000-000000000002", status: "rascunho", openedAt: "2026-12-07T09:00:00.000Z", purchaseOrderId: "cdcdcdcd-0000-4000-8000-0000000000aa" },
      ],
      hiddenManualReceiptsInReview: 1,
    });
    renderWizard();
    const panel = await goToItems();
    await userEvent.click(await within(panel).findByRole("button", { name: "Ver o efeito no estoque" }));
    const section = await within(panel).findByLabelText("Prévia da entrada");
    const warning = within(section).getByRole("status", { name: "Recebimento manual aberto deste fornecedor" });
    expect(within(warning).getByText("Há 3 recebimentos manuais abertos deste fornecedor")).toBeInTheDocument();
    expect(within(warning).getByText(/entrada e conta em dobro/u)).toBeInTheDocument();
    const list = within(warning).getByRole("list", { name: "Recebimentos manuais abertos do fornecedor" });
    expect(within(list).getByText("Recebimento em conferência, aberto em 05/12/2026 · sem pedido")).toBeInTheDocument();
    expect(within(list).getByText("Recebimento em rascunho, aberto em 07/12/2026 · com pedido")).toBeInTheDocument();
    expect(within(warning).getByText("1 recebimento fica fora do que o seu perfil vê.")).toBeInTheDocument();
    // Só aviso: a confirmação continua possível.
    expect(within(section).getByRole("button", { name: "Confirmar entrada no estoque" })).toBeEnabled();
    await expectNoAxeViolations(warning);
  });

  it("JUNCAO-O13: sem recebimento manual aberto (ou servidor sem o campo) não há aviso", async () => {
    server.xmlPreview = preview({ manualReceiptsInReview: [], hiddenManualReceiptsInReview: 0 });
    renderWizard();
    const panel = await goToItems();
    await userEvent.click(await within(panel).findByRole("button", { name: "Ver o efeito no estoque" }));
    const section = await within(panel).findByLabelText("Prévia da entrada");
    expect(within(section).queryByRole("status", { name: "Recebimento manual aberto deste fornecedor" })).toBeNull();
  });

  it("JUNCAO-O13: só recebimentos fora do alcance → o aviso conta sem listar", async () => {
    server.xmlPreview = preview({ manualReceiptsInReview: [], hiddenManualReceiptsInReview: 1 });
    renderWizard();
    const panel = await goToItems();
    await userEvent.click(await within(panel).findByRole("button", { name: "Ver o efeito no estoque" }));
    const warning = await within(panel).findByRole("status", { name: "Recebimento manual aberto deste fornecedor" });
    expect(within(warning).getByText("Há um recebimento manual aberto deste fornecedor")).toBeInTheDocument();
    expect(within(warning).queryByRole("list")).toBeNull();
  });

  it("valor derivado aparece como estimado e o resultado mostra o real", async () => {
    server.xmlConfirm = {
      receiptId: "rrrrrrrr-0000-4000-8000-000000000001", payableDocumentId: "pppppppp-0000-4000-8000-000000000001", replayed: false, orderStatus: null,
      receipt: makeReceipt({ status: "confirmado" }),
      movements: [{ lineId: "lllllll1", movementId: "99999999-0000-4000-8000-000000000001", productId: PRODUTO_FARINHA, lotId: null, qtyMilli: 24000, valueCents: 24000, averageUnitCost: "11.2500" }],
    };
    renderWizard();
    const panel = await goToItems();
    await userEvent.click(await within(panel).findByRole("button", { name: "Ver o efeito no estoque" }));
    const section = await within(panel).findByLabelText("Prévia da entrada");
    expect(within(section).getByText(/R\$ 11,0000/u).textContent).toContain("estimado");
    await userEvent.click(within(section).getByRole("button", { name: "Confirmar entrada no estoque" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada da nota" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    const result = await screen.findByLabelText("Resultado da entrada");
    expect(within(result).getByText(/custo médio real R\$ 11,2500/u)).toBeInTheDocument();
    const body = server.last("POST", /xml-entries$/u)?.arg as { previewHash: string; idempotencyKey: string; locationId: string; receivedDocumentId: string };
    expect(body).toMatchObject({ previewHash: HASH, locationId: DEPOSITO, receivedDocumentId: NOTE.id });
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
  });

  it("nota de homologação mostra o motivo e não deixa seguir", async () => {
    renderWizard(makeReceivedNote({ environment: "homologacao" }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Esta nota não pode dar entrada.")).toBeInTheDocument();
    expect(within(alert).getByText(/de homologação \(teste\)/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continuar" })).toBeNull();
    expect(server.count("POST", /xml-entries/u)).toBe(0);
  });

  it("o servidor recusa a nota (homologação na prévia): mostra o motivo do servidor", async () => {
    server.failAlways("POST", /xml-entries\/preview$/u, apiError(409, "PURCHASE_XML_HOMOLOGATION", "A nota é de homologação."));
    renderWizard();
    const panel = await goToItems();
    expect(await within(panel).findByText(/de homologação \(teste\)/u)).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Ver o efeito no estoque" })).toBeNull();
  });

  it("nota que já deu entrada: explica e não deixa seguir", async () => {
    server.xmlStatus = { receivedDocumentId: NOTE.id, accessKey: NOTE.accessKey, entered: true, enteredBy: "entrada_xml", receiptId: null, enterable: { ok: false, code: "PURCHASE_XML_ALREADY_ENTERED" } };
    renderWizard();
    expect(await screen.findByText(/Esta nota já deu entrada/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continuar" })).toBeNull();
  });

  it("390 px: os itens da nota continuam em cartões sem tabela", async () => {
    setViewport(390);
    renderWizard();
    const panel = await goToItems();
    expect(await within(panel).findByRole("list", { name: "Itens da nota" })).toBeInTheDocument();
    expect(within(panel).queryByRole("table")).toBeNull();
  });

  it("não tem violações de acessibilidade", async () => {
    renderWizard();
    const panel = await goToItems();
    await within(panel).findByRole("list", { name: "Itens da nota" });
    await within(panel).findByText("CX = 12 UN");
    await expectNoAxeViolations(document.body);
  });
});

describe("XmlEntryWizard — FIX-O10B (M-03): recebimento manual sem nota do mesmo fornecedor", () => {
  const OPEN = { id: "abababab-0000-4000-8000-000000000001", confirmedAt: "2026-12-10T12:00:00.000Z", purchaseOrderId: null, totalCostCents: 12000 };
  const refusal = () => apiError(409, "PURCHASE_XML_OPEN_MANUAL_RECEIPT", "Este fornecedor tem recebimento manual confirmado sem nota ligada.", { openReceipts: [OPEN], hiddenCount: 0 });

  beforeEach(() => {
    server = newFake({ receipts: [makeReceipt()] });
    server.xmlPreview = preview();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("a prévia recusada mostra o recebimento em aberto e leva ao vínculo (sem entrada nova)", async () => {
    server.failNext("POST", /xml-entries\/preview$/u, refusal());
    const onOpenChange = vi.fn();
    renderWizard(NOTE, { onOpenChange });
    const panel = await goToItems();
    const section = await within(panel).findByRole("region", { name: "Recebimento manual em aberto" });
    expect(within(section).getByText(/já entrou por um recebimento feito à mão/u)).toBeInTheDocument();
    expect(within(section).getByText(/R\$\s?120,00/u)).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Ver o efeito no estoque" })).not.toBeInTheDocument();
    await userEvent.click(within(section).getByRole("button", { name: "Ligar a nota a este recebimento" }));
    await waitFor(() => expect(server.count("POST", /receipt-note-links$/u)).toBe(1));
    expect(server.last("POST", /receipt-note-links$/u)?.arg).toMatchObject({ receiptId: OPEN.id, receivedDocumentId: NOTE.id });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(server.count("POST", /xml-entries$/u)).toBe(0);
    await expectNoAxeViolations(document.body);
  });

  it("FIX-F6-W6: nota de 2027 cobrada por outro valor: a tela diz quanto antes de ligar; valor igual ou torto não acrescenta nada", async () => {
    const texts: string[] = [];
    for (const noteAmountDueCents of [108_610, OPEN.totalCostCents, "108610"]) {
      server.failNext("POST", /xml-entries\/preview$/u, apiError(409, "PURCHASE_XML_OPEN_MANUAL_RECEIPT", "SINTETICO", { openReceipts: [OPEN], hiddenCount: 0, noteAmountDueCents }));
      const view = renderWizard();
      const panel = await goToItems();
      texts.push((await within(panel).findByRole("region", { name: "Recebimento manual em aberto" })).textContent ?? "");
      view.unmount();
    }
    expect(texts[0]).toMatch(/O fornecedor cobra R\$\s?1\.086,10 nesta nota, com CBS e IBS\. Ligar não muda a conta a pagar do recebimento/u);
    expect(texts[1]).not.toContain("O fornecedor cobra");
    expect(texts[2]).not.toContain("O fornecedor cobra");
  });

  it("\"é outra compra\" pede o motivo, grava e refaz a prévia", async () => {
    server.failNext("POST", /xml-entries\/preview$/u, refusal());
    renderWizard();
    const panel = await goToItems();
    const section = await within(panel).findByRole("region", { name: "Recebimento manual em aberto" });
    await userEvent.click(within(section).getByRole("button", { name: "É outra compra" }));
    const dialog = await screen.findByRole("dialog", { name: "Registrar que a nota é de outra compra" });
    await userEvent.type(within(dialog).getByLabelText("Motivo"), "Nota da reposição de janeiro.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Registrar e continuar" }));
    await waitFor(() => expect(server.count("POST", /receipt-note-dismissals$/u)).toBe(1));
    expect(server.last("POST", /receipt-note-dismissals$/u)?.arg).toMatchObject({ receivedDocumentId: NOTE.id, receiptIds: [OPEN.id], reason: "Nota da reposição de janeiro." });
    await waitFor(() => expect(server.count("POST", /xml-entries\/preview$/u)).toBe(2));
    expect(await within(panel).findByRole("list", { name: "Itens da nota" })).toBeInTheDocument();
  });
});