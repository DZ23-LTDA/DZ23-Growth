import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { OrderForm } from "./OrderForm";
import { DEPOSITO, FORNECEDOR_A, PRODUTO_FARINHA, apiError, fakeApi, installFake, makeLine, makeOrder, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

function renderForm(props: Partial<Parameters<typeof OrderForm>[0]> = {}) {
  return renderPurchases(<OrderForm open onOpenChange={vi.fn()} {...props} />);
}

async function fillValidOrder() {
  const panel = await screen.findByRole("dialog", { name: "Novo pedido" });
  await within(panel).findByRole("option", { name: "Moinho Sul" });
  await within(panel).findByRole("option", { name: "Depósito Central" });
  await within(panel).findByRole("option", { name: "Farinha de trigo" });
  await userEvent.selectOptions(within(panel).getByLabelText("Fornecedor"), FORNECEDOR_A);
  await userEvent.selectOptions(within(panel).getByLabelText("Depósito que vai receber"), DEPOSITO);
  await userEvent.selectOptions(within(panel).getByLabelText("Produto"), PRODUTO_FARINHA);
  await userEvent.type(within(panel).getByLabelText("Quantidade"), "2");
  await userEvent.clear(within(panel).getByLabelText("Unidade de compra"));
  await userEvent.type(within(panel).getByLabelText("Unidade de compra"), "cx");
  await userEvent.clear(within(panel).getByLabelText("Fator (CX com quantas unidades?)"));
  await userEvent.type(within(panel).getByLabelText("Fator (CX com quantas unidades?)"), "12");
  await userEvent.type(within(panel).getByLabelText("Preço unitário"), "50,25");
  return panel;
}

describe("OrderForm — novo pedido de compra (F5-F1)", () => {
  beforeEach(() => {
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
    localStorage.clear();
  });

  it("recusa o envio incompleto com a mensagem ao lado do campo e não chama o servidor", async () => {
    renderForm();
    const panel = await screen.findByRole("dialog", { name: "Novo pedido" });
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar rascunho" }));
    expect(await within(panel).findByText("Escolha o fornecedor.")).toBeInTheDocument();
    expect(within(panel).getByText("Escolha o depósito que vai receber.")).toBeInTheDocument();
    expect(within(panel).getByText("Item 1: Escolha o produto.")).toBeInTheDocument();
    expect(server.count("POST", /\/api\/purchases\/orders$/u)).toBe(0);
  });

  it("envia quantidade em milésimos, preço em centavos e fator ×10⁴, sem total calculado", async () => {
    const onSaved = vi.fn();
    renderForm({ onSaved });
    const panel = await fillValidOrder();
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar rascunho" }));
    await waitFor(() => expect(server.count("POST", /\/api\/purchases\/orders$/u)).toBe(1));
    const body = server.last("POST", /\/api\/purchases\/orders$/u)?.arg as Record<string, unknown>;
    expect(body).toMatchObject({
      supplierPartyId: FORNECEDOR_A,
      locationId: DEPOSITO,
      lines: [{ productId: PRODUTO_FARINHA, qtyMilli: 2000, purchaseUnit: "CX", conversionFactor4: 120000, unitPriceCents: 5025 }],
    });
    expect((body.idempotencyKey as string).length).toBeGreaterThanOrEqual(16);
    expect(JSON.stringify(body)).not.toMatch(/totalCents|lineTotalCents|goodsCents/u);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it("quantidade com ponto é recusada com o motivo", async () => {
    renderForm();
    const panel = await fillValidOrder();
    await userEvent.clear(within(panel).getByLabelText("Quantidade"));
    await userEvent.type(within(panel).getByLabelText("Quantidade"), "1.5");
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar rascunho" }));
    expect(await within(panel).findByText(/use vírgula para decimais/u)).toBeInTheDocument();
    expect(server.count("POST", /\/api\/purchases\/orders$/u)).toBe(0);
  });

  it("erro do servidor aparece no painel e nada é perdido", async () => {
    server.failNext("POST", /\/api\/purchases\/orders$/u, apiError(422, "PURCHASE_LOCATION_INVALID", "Depósito inexistente, desativado ou fora do seu alcance."));
    renderForm();
    const panel = await fillValidOrder();
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar rascunho" }));
    expect(await within(panel).findByText("Depósito inexistente, desativado ou fora do seu alcance.")).toBeInTheDocument();
    expect(within(panel).getByLabelText("Preço unitário")).toHaveValue("50,25");
  });

  it("edita o rascunho com a versão que a pessoa viu e troca as linhas", async () => {
    const order = makeOrder({ status: "rascunho", version: 4 });
    server.orders = [order];
    renderForm({ order });
    const panel = await screen.findByRole("dialog", { name: `Editar o pedido ${order.number}` });
    const qty = await within(panel).findByLabelText("Quantidade");
    expect(qty).toHaveValue("2");
    expect(within(panel).getByLabelText("Preço unitário")).toHaveValue("50,00");
    expect(within(panel).getByLabelText("Fator (CX com quantas unidades?)")).toHaveValue("12");
    await userEvent.clear(qty);
    await userEvent.type(qty, "3,5");
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(server.count("PATCH", /\/api\/purchases\/orders\/[^/]+$/u)).toBe(1));
    expect(server.last("PATCH", /\/api\/purchases\/orders\/[^/]+$/u)?.arg).toMatchObject({ expectedVersion: 4, lines: [{ qtyMilli: 3500, unitPriceCents: 5000, conversionFactor4: 120000 }] });
  });

  it("G-04: apagar o frete e o desconto na edição manda zero (não deixa o valor antigo)", async () => {
    const order = makeOrder({ status: "rascunho", version: 2, freightCents: 1000, discountCents: 300, insuranceCents: 200, otherCents: 100 });
    server.orders = [order];
    renderForm({ order });
    const panel = await screen.findByRole("dialog", { name: `Editar o pedido ${order.number}` });
    for (const label of ["Frete", "Desconto do pedido", "Seguro", "Outras despesas"]) {
      const field = await within(panel).findByLabelText(label);
      expect(field).not.toHaveValue("");
      await userEvent.clear(field);
    }
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(server.count("PATCH", /\/api\/purchases\/orders\/[^/]+$/u)).toBe(1));
    expect(server.last("PATCH", /\/api\/purchases\/orders\/[^/]+$/u)?.arg).toMatchObject({ expectedVersion: 2, freightCents: 0, discountCents: 0, insuranceCents: 0, otherCents: 0 });
  });

  it("P-d: edita seguro, outras despesas, IPI, ST, desconto da linha e a condição de pagamento", async () => {
    renderForm();
    const panel = await fillValidOrder();
    await userEvent.type(within(panel).getByLabelText("Seguro"), "7,00");
    await userEvent.type(within(panel).getByLabelText("Outras despesas"), "5,00");
    await userEvent.type(within(panel).getByLabelText("Desconto do item"), "1,25");
    await userEvent.type(within(panel).getByLabelText("IPI do item"), "2,50");
    await userEvent.type(within(panel).getByLabelText("ICMS-ST do item"), "3,75");
    await userEvent.click(within(panel).getByRole("button", { name: "Adicionar parcela" }));
    await userEvent.type(within(panel).getByLabelText("Prazo da parcela 1 (dias)"), "30");
    await userEvent.type(within(panel).getByLabelText("Percentual da parcela 1"), "50");
    await userEvent.click(within(panel).getByRole("button", { name: "Adicionar parcela" }));
    await userEvent.type(within(panel).getByLabelText("Prazo da parcela 2 (dias)"), "60");
    await userEvent.type(within(panel).getByLabelText("Percentual da parcela 2"), "50");
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar rascunho" }));
    await waitFor(() => expect(server.count("POST", /\/api\/purchases\/orders$/u)).toBe(1));
    expect(server.last("POST", /\/api\/purchases\/orders$/u)?.arg).toMatchObject({
      insuranceCents: 700,
      otherCents: 500,
      paymentTerms: { installments: [{ days: 30, percentPpm: 500_000 }, { days: 60, percentPpm: 500_000 }] },
      lines: [{ discountCents: 125, ipiCents: 250, icmsStCents: 375 }],
    });
  });

  it("P-d: a edição abre com a condição de pagamento, o seguro e os impostos da linha do pedido", async () => {
    const order = makeOrder({
      status: "rascunho",
      insuranceCents: 700,
      paymentTerms: { installments: [{ days: 0, percentPpm: 400_000 }, { days: 28, percentPpm: 600_000 }] },
      lines: [makeLine({ ipiCents: 250, icmsStCents: 375, discountCents: 125 })],
    });
    server.orders = [order];
    renderForm({ order });
    const panel = await screen.findByRole("dialog", { name: `Editar o pedido ${order.number}` });
    expect(await within(panel).findByLabelText("Seguro")).toHaveValue("7,00");
    expect(within(panel).getByLabelText("IPI do item")).toHaveValue("2,50");
    expect(within(panel).getByLabelText("Prazo da parcela 2 (dias)")).toHaveValue("28");
    expect(within(panel).getByLabelText("Percentual da parcela 1")).toHaveValue("40");
  });

  it("P-d: percentual inválido na parcela é recusado com o motivo e nada vai ao servidor", async () => {
    renderForm();
    const panel = await fillValidOrder();
    await userEvent.click(within(panel).getByRole("button", { name: "Adicionar parcela" }));
    await userEvent.type(within(panel).getByLabelText("Prazo da parcela 1 (dias)"), "30");
    await userEvent.type(within(panel).getByLabelText("Percentual da parcela 1"), "abc");
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar rascunho" }));
    expect(await within(panel).findByText(/Parcela 1: percentual/u)).toBeInTheDocument();
    expect(server.count("POST", /\/api\/purchases\/orders$/u)).toBe(0);
  });

  it("outra pessoa mexeu no pedido: mostra a mensagem do servidor e mantém o que foi digitado", async () => {
    const order = makeOrder({ status: "rascunho", version: 4 });
    server.orders = [order];
    server.failNext("PATCH", /\/api\/purchases\/orders\/[^/]+$/u, apiError(409, "PURCHASE_ORDER_CONCURRENT_UPDATE", "O pedido mudou: recarregue e tente de novo."));
    renderForm({ order });
    const panel = await screen.findByRole("dialog", { name: `Editar o pedido ${order.number}` });
    await userEvent.click(await within(panel).findByRole("button", { name: "Salvar alterações" }));
    expect(await within(panel).findByText("O pedido mudou: recarregue e tente de novo.")).toBeInTheDocument();
  });

  it("P-d: quem só compra (sem ver o estoque) escolhe o depósito pela rota de compras", async () => {
    mocks.access.options = { deny: ["inventory"] };
    renderForm();
    const panel = await screen.findByRole("dialog", { name: "Novo pedido" });
    expect(await within(panel).findByRole("option", { name: "Depósito Central" })).toBeInTheDocument();
    expect(server.count("GET", /\/api\/purchases\/locations$/u)).toBe(1);
    expect(server.count("GET", /\/api\/inventory\/v2\/locations$/u)).toBe(0);
    expect(within(panel).queryByText(/O seu perfil não vê os depósitos/u)).toBeNull();
  });

  it("sem acesso a compras: explica em vez de deixar o campo de depósito vazio sem motivo", async () => {
    mocks.access.options = { deny: ["purchases"] };
    renderForm();
    expect(await screen.findByText(/O seu perfil não vê os depósitos de compras/u)).toBeInTheDocument();
    expect(server.count("GET", /\/api\/purchases\/locations$/u)).toBe(0);
    expect(server.count("GET", /\/api\/inventory\/v2\/locations$/u)).toBe(0);
  });

  it("não tem violações de acessibilidade", async () => {
    renderForm();
    await screen.findByRole("dialog", { name: "Novo pedido" });
    await expectNoAxeViolations(document.body);
  });
});
