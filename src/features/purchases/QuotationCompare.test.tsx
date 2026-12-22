import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { QuotationCompare } from "./QuotationCompare";
import { QuotationsList } from "./QuotationsList";
import { DEPOSITO, FORNECEDOR_A, FORNECEDOR_B, PRODUTO_ACUCAR, PRODUTO_FARINHA, fakeApi, installFake, makeQuotation, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;
const QUOTATION = makeQuotation();

function renderCompare(props: Partial<Parameters<typeof QuotationCompare>[0]> = {}) {
  server.quotations = [QUOTATION];
  return renderPurchases(<QuotationCompare quotationId={QUOTATION.id} onOpenChange={vi.fn()} {...props} />);
}

describe("QuotationCompare — comparativo de propostas (F5-F1)", () => {
  beforeEach(() => {
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("comparativo destaca o menor preço por item", async () => {
    renderCompare();
    const table = await screen.findByRole("table", { name: "Comparativo de preços por item" });
    const rowOf = (name: string) => within(table).getByText(name).closest("tr")!;
    // colunas: produto, quantidade, Moinho Sul, Granja Leste
    const farinha = within(rowOf("Farinha de trigo")).getAllByRole("cell");
    expect(within(farinha[3]!).getByText("Menor preço")).toBeInTheDocument();
    expect(within(farinha[2]!).queryByText("Menor preço")).toBeNull();
    const acucar = within(rowOf("Açúcar refinado")).getAllByRole("cell");
    expect(within(acucar[2]!).getByText("Menor preço")).toBeInTheDocument();
    expect(within(acucar[3]!).queryByText("Menor preço")).toBeNull();
  });

  it("mostra o total e o prazo de cada fornecedor como o servidor calculou", async () => {
    renderCompare();
    const totals = await screen.findByLabelText("Total por fornecedor");
    expect(within(totals).getByText(/R\$\s*60,00 · 2 itens · até 5 dias/u)).toBeInTheDocument();
    expect(within(totals).getByText(/R\$\s*57,50 · 2 itens · até 7 dias/u)).toBeInTheDocument();
  });

  it("Gerar pedidos manda a escolha (o menor preço vem marcado) e o depósito", async () => {
    renderCompare();
    const section = await screen.findByLabelText("Gerar pedidos");
    await within(section).findByRole("option", { name: "Depósito Central" });
    await userEvent.selectOptions(within(section).getByLabelText("Depósito que vai receber"), DEPOSITO);
    await userEvent.click(within(section).getByRole("button", { name: "Gerar pedidos" }));
    await waitFor(() => expect(server.count("POST", /\/choose$/u)).toBe(1));
    const body = server.last("POST", /\/choose$/u)?.arg as { choice: Array<{ productId: string; supplierPartyId: string }>; locationId: string; idempotencyKey: string };
    expect(body.locationId).toBe(DEPOSITO);
    expect(body.choice).toEqual(expect.arrayContaining([
      { productId: PRODUTO_FARINHA, supplierPartyId: FORNECEDOR_B },
      { productId: PRODUTO_ACUCAR, supplierPartyId: FORNECEDOR_A },
    ]));
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
  });

  it("sem depósito escolhido não gera pedidos", async () => {
    renderCompare();
    const section = await screen.findByLabelText("Gerar pedidos");
    await userEvent.click(within(section).getByRole("button", { name: "Gerar pedidos" }));
    expect(await within(section).findByText("Escolha o depósito que vai receber.")).toBeInTheDocument();
    expect(server.count("POST", /\/choose$/u)).toBe(0);
  });

  it("quem não pode criar compra não vê Gerar pedidos", async () => {
    mocks.access.options = { denyActions: [["purchases", "create"]] };
    renderCompare();
    await screen.findByRole("table", { name: "Comparativo de preços por item" });
    expect(screen.queryByLabelText("Gerar pedidos")).toBeNull();
  });

  it("registra a proposta de um fornecedor com preço em centavos", async () => {
    server.quotations = [QUOTATION];
    renderPurchases(<QuotationCompare quotationId={QUOTATION.id} onOpenChange={vi.fn()} />);
    const section = await screen.findByLabelText("Registrar proposta");
    await within(section).findByRole("option", { name: "Moinho Sul" });
    await userEvent.selectOptions(within(section).getByLabelText("Fornecedor que respondeu"), FORNECEDOR_A);
    await userEvent.type(within(section).getByLabelText("Preço de Farinha de trigo"), "4,10");
    await userEvent.click(within(section).getByRole("button", { name: "Registrar proposta" }));
    await waitFor(() => expect(server.count("POST", /\/proposals$/u)).toBe(1));
    expect(server.last("POST", /\/proposals$/u)?.arg).toMatchObject({ supplierPartyId: FORNECEDOR_A, lines: [{ productId: PRODUTO_FARINHA, unitPriceCents: 410, leadTimeDays: null }] });
  });

  it("390 px: o comparativo vira cartões", async () => {
    setViewport(390);
    renderCompare();
    const list = await screen.findByRole("list", { name: "Comparativo de preços por item" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("não tem violações de acessibilidade", async () => {
    renderCompare();
    await screen.findByRole("table", { name: "Comparativo de preços por item" });
    await expectNoAxeViolations(document.body);
  });
});

describe("QuotationsList — cotações (F5-F1)", () => {
  beforeEach(() => {
    server = newFake({ quotations: [QUOTATION] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("mostra quantos fornecedores responderam e a situação", async () => {
    renderPurchases(<QuotationsList onOpen={vi.fn()} />);
    const table = await screen.findByRole("table", { name: "Cotações" });
    expect(within(table).getByText("2 de 2 responderam")).toBeInTheDocument();
    expect(within(table).getByText("Aberta")).toBeInTheDocument();
  });

  it("sem cotações: explica o passo seguinte", async () => {
    server.quotations = [];
    renderPurchases(<QuotationsList onOpen={vi.fn()} onNew={vi.fn()} />);
    expect(await screen.findByText("Nenhuma cotação ainda")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Nova cotação" })).toBeInTheDocument();
  });

  it("não tem violações de acessibilidade", async () => {
    const { container } = renderPurchases(<QuotationsList onOpen={vi.fn()} />);
    await screen.findByRole("table", { name: "Cotações" });
    await expectNoAxeViolations(container);
  });
});
