import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import type { Receipt, ReceiptPreview } from "./api";
import { ReceiptForm } from "./ReceiptForm";
import { PRODUTO_FARINHA, fakeApi, installFake, makeReceipt, newFake, renderPurchases, type FakePurchases } from "./test-utils";

/* O crédito de imposto no recebimento feito à mão: a tela só pergunta quando o servidor diz que a empresa tem crédito, e quem calcula é ele. */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;
const LINE = {
  id: "dddddddd-0000-4000-8000-000000000001", lineNo: 1, orderLineId: null, productId: PRODUTO_FARINHA, qtyMilli: 10000, purchaseUnit: "UN", conversionFactor4: 10000,
  stockQtyMilli: 10000, unitPriceCents: 10000, discountCents: 0, ipiCents: 0, icmsStCents: 0, productCents: 100000, costCents: 100000, lot: null, stockMovementId: null,
};
const MISSING = { status: "nao_informado" as const, message: "Lucro Real: o custo está sem abater os créditos de imposto.", asksPisCofinsBefore: "2027-03-01" };
const CALCULADO = { status: "calculado" as const, message: "O custo já saiu sem os créditos." };
const TAX = { issuedOn: "2027-01-10", supplierRegime: "normal" as const, icmsCents: 18000, pisCofinsTaxed: true, ownUse: false, credits: { icmsCents: 18000, pisCents: 1353, cofinsCents: 6232 } };

function open(receipt: Receipt, acquisitionCredit?: ReceiptPreview["acquisitionCredit"]) {
  server.receipts = [receipt];
  server.receiptPreview = {
    receipt, stockEffects: [{ lineId: LINE.id, productId: PRODUTO_FARINHA, qtyMilli: 10000, valueCents: 100000, estimatedAverageCost: "100.0000" }],
    previewHash: "c".repeat(64), costVisible: true, pendingDivergenceIds: [], canAcceptDivergences: true, ...(acquisitionCredit ? { acquisitionCredit } : {}),
  };
  return renderPurchases(<ReceiptForm receiptId={receipt.id} onOpenChange={vi.fn()} />);
}
const preview = async () => userEvent.click(await screen.findByRole("button", { name: "Ver prévia da entrada" }));
const sent = () => server.last("PUT", /\/lines$/u)?.arg as { invoice?: unknown; lines: Array<Record<string, unknown>> };
const save = () => userEvent.click(screen.getByRole("button", { name: "Salvar conferência" }));

describe("Recebimento feito à mão: dados da nota para o crédito de imposto", () => {
  beforeEach(() => {
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("empresa sem crédito: nenhum campo e nenhum aviso", async () => {
    open(makeReceipt({ status: "em_conferencia", lines: [LINE] }));
    await preview();
    await screen.findByLabelText("Prévia da entrada no estoque");
    expect(screen.queryByRole("button", { name: "Informar os dados da nota" })).toBeNull();
    expect(screen.queryByLabelText("Data da nota")).toBeNull();
  });

  it("empresa com crédito: a prévia explica, os campos abrem e vão em centavos", async () => {
    const view = open(makeReceipt({ status: "em_conferencia", lines: [LINE] }), MISSING);
    await preview();
    expect(await screen.findByText(/sem abater os créditos/u)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Informar os dados da nota" }));
    await userEvent.type(screen.getByLabelText("Data da nota"), "2027-01-10");
    await userEvent.selectOptions(screen.getByLabelText("Tipo do fornecedor"), "normal");
    await userEvent.type(screen.getByLabelText(/^ICMS da nota de /u), "180,00");
    await userEvent.selectOptions(screen.getByLabelText(/^Para que é a compra de /u), "revenda");
    await userEvent.selectOptions(screen.getByLabelText(/^PIS e Cofins de /u), "sim");
    await expectNoAxeViolations(view.container);
    await save();
    await waitFor(() => expect(sent()).toMatchObject({ invoice: { issuedOn: "2027-01-10", supplierRegime: "normal" }, lines: [{ invoiceTax: { icmsCents: 18000, pisCofinsTaxed: true, ownUse: false } }] }));
  });

  it("nada é presumido: sem a data, o tipo ou a resposta do item, avisa e não envia", async () => {
    open(makeReceipt({ status: "em_conferencia", lines: [LINE] }), MISSING);
    await preview();
    await userEvent.click(await screen.findByRole("button", { name: "Informar os dados da nota" }));
    await save();
    expect(screen.getByRole("alert")).toHaveTextContent(/data da nota/iu);
    await userEvent.type(screen.getByLabelText("Data da nota"), "2027-01-10");
    await save();
    expect(screen.getByRole("alert")).toHaveTextContent(/tipo do fornecedor/iu);
    await userEvent.selectOptions(screen.getByLabelText("Tipo do fornecedor"), "simples");
    await save();
    expect(screen.getByRole("alert")).toHaveTextContent(/revender ou produzir/u);
    await userEvent.selectOptions(screen.getByLabelText(/^Para que é a compra de /u), "revenda");
    await save();
    expect(screen.getByRole("alert")).toHaveTextContent(/PIS e Cofins/u);
    expect(server.count("PUT", /\/lines$/u)).toBe(0);
  });

  it("no Lucro Presumido não pergunta PIS e Cofins", async () => {
    open(makeReceipt({ status: "em_conferencia", lines: [LINE] }), { status: MISSING.status, message: MISSING.message });
    await preview();
    await userEvent.click(await screen.findByRole("button", { name: "Informar os dados da nota" }));
    expect(screen.queryByLabelText(/^PIS e Cofins de /u)).toBeNull();
    await userEvent.type(screen.getByLabelText("Data da nota"), "2027-01-10");
    await userEvent.selectOptions(screen.getByLabelText("Tipo do fornecedor"), "normal");
    await userEvent.selectOptions(screen.getByLabelText(/^Para que é a compra de /u), "revenda");
    await save();
    await waitFor(() => expect(sent().lines[0]!.invoiceTax).toEqual({ icmsCents: 0, pisCofinsTaxed: false, ownUse: false }));
  });

  it("reabrir mostra o que foi salvo, e dá para tirar os dados da nota", async () => {
    open(makeReceipt({ status: "em_conferencia", lines: [{ ...LINE, costCents: 74415, invoiceTax: TAX }] }), { ...CALCULADO, asksPisCofinsBefore: "2027-03-01" });
    expect(await screen.findByLabelText("Data da nota")).toHaveValue("2027-01-10");
    expect(screen.getByLabelText(/^ICMS da nota de /u)).toHaveValue("180,00");
    expect(screen.getByLabelText(/^Para que é a compra de /u)).toHaveValue("revenda");
    expect(await screen.findByLabelText(/^PIS e Cofins de /u)).toHaveValue("sim");
    await userEvent.click(screen.getByRole("button", { name: "Tirar os dados da nota" }));
    await save();
    await waitFor(() => expect(sent()).not.toHaveProperty("invoice"));
    expect(sent().lines[0]).not.toHaveProperty("invoiceTax");
  });

  it("compra para uso da empresa: não pergunta PIS e Cofins e vai marcada", async () => {
    open(makeReceipt({ status: "em_conferencia", lines: [LINE] }), MISSING);
    await preview();
    await userEvent.click(await screen.findByRole("button", { name: "Informar os dados da nota" }));
    await userEvent.type(screen.getByLabelText("Data da nota"), "2027-01-10");
    await userEvent.selectOptions(screen.getByLabelText("Tipo do fornecedor"), "normal");
    await userEvent.selectOptions(screen.getByLabelText(/^Para que é a compra de /u), "uso");
    expect(screen.queryByLabelText(/^PIS e Cofins de /u)).toBeNull();
    await save();
    await waitFor(() => expect(sent().lines[0]!.invoiceTax).toEqual({ icmsCents: 0, pisCofinsTaxed: false, ownUse: true }));
  });

  it("nota de 01/03 em diante não pede PIS e Cofins, na hora de digitar e ao reabrir; a empresa do Presumido também não, ao reabrir", async () => {
    const first = open(makeReceipt({ status: "em_conferencia", lines: [LINE] }), MISSING);
    await preview();
    await userEvent.click(await screen.findByRole("button", { name: "Informar os dados da nota" }));
    expect(screen.getByLabelText(/^PIS e Cofins de /u)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Data da nota"), "2027-03-01");
    expect(screen.queryByLabelText(/^PIS e Cofins de /u)).toBeNull();
    first.unmount();
    for (const [issuedOn, credit] of [["2027-03-01", { ...CALCULADO, asksPisCofinsBefore: "2027-03-01" }], ["2027-01-10", CALCULADO]] as const) {
      const view = open(makeReceipt({ status: "em_conferencia", lines: [{ ...LINE, invoiceTax: { ...TAX, issuedOn, pisCofinsTaxed: false } }] }), credit);
      expect(await screen.findByLabelText("Data da nota")).toHaveValue(issuedOn);
      await waitFor(() => expect(server.count("GET", /\/preview/u) + server.count("POST", /\/preview/u)).toBeGreaterThan(0));
      expect(screen.queryByLabelText(/^PIS e Cofins de /u)).toBeNull();
      await save();
      await waitFor(() => expect(sent().lines[0]!.invoiceTax).toMatchObject({ pisCofinsTaxed: false, ownUse: false }));
      view.unmount();
    }
  });

  it("a prévia mostra o item que ficou sem crédito e o que conferir", async () => {
    open(makeReceipt({ status: "em_conferencia", lines: [{ ...LINE, invoiceTax: TAX }] }), { ...CALCULADO, items: [{ lineId: LINE.id, message: "Este produto já pagou o imposto na fábrica: confira com o contador." }] });
    await preview();
    expect(within(await screen.findByRole("list", { name: "Itens sem crédito de imposto" })).getByText(/já pagou o imposto na fábrica/u)).toBeInTheDocument();
  });

  it("confirmado: mostra o valor da compra, o crédito e o custo", async () => {
    open(makeReceipt({ status: "confirmado", totalCostCents: 74415, lines: [{ ...LINE, costCents: 74415, invoiceTax: TAX }] }));
    const row = async (label: string) => (await screen.findByText(label)).closest("div")!;
    expect(within(await row("Valor da compra")).getByText(/1\.000,00/u)).toBeInTheDocument();
    expect(within(await row("Créditos de imposto fora do custo")).getByText(/255,85/u)).toBeInTheDocument();
    expect(within(await row("Custo total da entrada")).getByText(/744,15/u)).toBeInTheDocument();
  });
});
