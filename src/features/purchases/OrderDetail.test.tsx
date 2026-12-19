import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { OrderDetail } from "./OrderDetail";
import { apiError, fakeApi, installFake, makeLine, makeOrder, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

const HASH = "f".repeat(64);

/** Linhas que NÃO somam o total do cabeçalho: prova que a tela mostra o que o servidor devolveu e não refaz a conta. */
const COM_TOTAL_DO_SERVIDOR = makeOrder({
  status: "aprovado",
  goodsCents: 120000,
  freightCents: 2500,
  discountCents: 1000,
  totalCents: 123456,
  lines: [makeLine({ qtyMilli: 2000, unitPriceCents: 5000, lineTotalCents: 98765, description: "Farinha de trigo" })],
});

function renderDetail(order: ReturnType<typeof makeOrder>, handlers: Partial<Parameters<typeof OrderDetail>[0]> = {}) {
  server.orders = [order];
  return renderPurchases(<OrderDetail orderId={order.id} onOpenChange={vi.fn()} onEdit={vi.fn()} onReceive={vi.fn()} {...handlers} />);
}

describe("OrderDetail — pedido, totais e aprovação (F5-F1)", () => {
  beforeEach(() => {
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("totais e custo vêm do servidor", async () => {
    renderDetail(COM_TOTAL_DO_SERVIDOR);
    const totals = await screen.findByLabelText("Totais do pedido");
    expect(within(totals).getByText(/R\$\s*1\.234,56/u)).toBeInTheDocument();
    expect(within(totals).getByText(/R\$\s*1\.200,00/u)).toBeInTheDocument();
    // O total da linha é o do servidor (987,65), não quantidade × preço (100,00 → 2 × 50,00).
    const table = screen.getByRole("table", { name: "Itens do pedido" });
    expect(within(table).getByText(/R\$\s*987,65/u)).toBeInTheDocument();
    expect(screen.queryByText(/R\$\s*100,00/u)).toBeNull();
  });

  it("G-08: seguro e outras despesas aparecem separados, cada um com o valor do servidor (sem soma)", async () => {
    renderDetail(makeOrder({ status: "aprovado", insuranceCents: 700, otherCents: 500 }));
    const totals = await screen.findByLabelText("Totais do pedido");
    expect(within(totals).getByText("Seguro").nextElementSibling).toHaveTextContent(/R\$\s*7,00/u);
    expect(within(totals).getByText("Outras despesas").nextElementSibling).toHaveTextContent(/R\$\s*5,00/u);
    expect(within(totals).queryByText(/R\$\s*12,00/u)).toBeNull();
  });

  it("G-09: prévia da aprovação falha: Recusar continua e aparece Tentar de novo", async () => {
    server.failNext("GET", /\/preview$/u, apiError(500, "INTERNAL", "Falha ao montar a prévia."));
    renderDetail(makeOrder({ status: "aguardando_aprovacao" }));
    expect(await screen.findByText(/Não foi possível conferir se você pode aprovar/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Recusar" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Aprovar pedido" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("button", { name: "Aprovar pedido" })).toBeInTheDocument();
  });

  it("P-d: o diálogo de aprovar mostra quem criou o pedido (nome do servidor)", async () => {
    server.orderPreview = (order) => ({ order: { ...order, createdByName: "Ana Compradora SINTETICO" }, createdByName: "Ana Compradora SINTETICO", previewHash: HASH, approvalRule: null, differentApproverRequired: false, canApprove: true });
    const order = makeOrder({ status: "aguardando_aprovacao" });
    renderDetail(order);
    await userEvent.click(await screen.findByRole("button", { name: "Aprovar pedido" }));
    const dialog = await screen.findByRole("dialog", { name: `Aprovar o pedido ${order.number}` });
    expect(await within(dialog).findByText("Ana Compradora SINTETICO")).toBeInTheDocument();
    expect(within(dialog).getByText("Criado por")).toBeInTheDocument();
  });

  it("P-d: sem o nome do criador na prévia, o diálogo não inventa (nem mostra o id)", async () => {
    const order = makeOrder({ status: "aguardando_aprovacao", createdBy: "usuario-criador-1" });
    renderDetail(order);
    await userEvent.click(await screen.findByRole("button", { name: "Aprovar pedido" }));
    const dialog = await screen.findByRole("dialog", { name: `Aprovar o pedido ${order.number}` });
    await within(dialog).findByText(/Total do pedido/u);
    expect(within(dialog).queryByText("usuario-criador-1")).toBeNull();
    expect(within(dialog).queryByText("Criado por")).toBeNull();
  });

  it("mostra a conversão da unidade de compra: CX = 12 UN", async () => {
    renderDetail(COM_TOTAL_DO_SERVIDOR);
    expect(await screen.findByText("CX = 12 UN")).toBeInTheDocument();
  });

  it("criador acima da alçada não vê Aprovar", async () => {
    server.orderPreview = (order) => ({
      order, previewHash: HASH, differentApproverRequired: true, canApprove: false,
      approvalRule: { id: "r1", minTotalCents: 500000, requireDifferentApprover: true, active: true, version: 1 },
    });
    renderDetail(makeOrder({ status: "aguardando_aprovacao", totalCents: 900000 }));
    expect(await screen.findByText(/Você não pode aprovar o próprio pedido acima de R\$\s*5\.000,00/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Aprovar pedido" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Recusar" })).toBeNull();
  });

  it("quem pode aprovar vê Aprovar, confere o resumo e envia o previewHash", async () => {
    server.orderPreview = (order) => ({ order, previewHash: HASH, approvalRule: null, differentApproverRequired: false, canApprove: true });
    const order = makeOrder({ status: "aguardando_aprovacao", totalCents: 77700 });
    renderDetail(order);
    await userEvent.click(await screen.findByRole("button", { name: "Aprovar pedido" }));
    const dialog = await screen.findByRole("dialog", { name: `Aprovar o pedido ${order.number}` });
    expect(await within(dialog).findByText(/R\$\s*777,00/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Para desfazer: cancele o pedido antes do primeiro recebimento/u)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Aprovar pedido" }));
    await waitFor(() => expect(server.count("POST", /\/approve$/u)).toBe(1));
    const body = server.last("POST", /\/approve$/u)?.arg as { previewHash: string; idempotencyKey: string };
    expect(body.previewHash).toBe(HASH);
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
  });

  it("pedido que mudou depois da prévia: explica e deixa ver de novo antes de aprovar", async () => {
    const order = makeOrder({ status: "aguardando_aprovacao" });
    renderDetail(order);
    await userEvent.click(await screen.findByRole("button", { name: "Aprovar pedido" }));
    const dialog = await screen.findByRole("dialog", { name: `Aprovar o pedido ${order.number}` });
    await within(dialog).findByText(/Total do pedido/u);
    server.failNext("POST", /\/approve$/u, apiError(409, "PURCHASE_ORDER_PREVIEW_STALE", "stale"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Aprovar pedido" }));
    expect(await within(dialog).findByText(/O pedido mudou depois que você abriu/u)).toBeInTheDocument();
    const previewsBefore = server.count("GET", /\/preview$/u);
    await userEvent.click(within(dialog).getByRole("button", { name: "Ver o pedido de novo" }));
    await waitFor(() => expect(server.count("GET", /\/preview$/u)).toBeGreaterThan(previewsBefore));
  });

  it("comprador não vê Aprovar nem Recusar, e nem pede a prévia da aprovação", async () => {
    mocks.access.options = { denyActions: [["purchases", "approve"]] };
    renderDetail(makeOrder({ status: "aguardando_aprovacao" }));
    await screen.findByText("Aguardando aprovação");
    expect(screen.queryByRole("button", { name: "Aprovar pedido" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Recusar" })).toBeNull();
    expect(server.count("GET", /\/preview$/u)).toBe(0);
  });

  it("rascunho: envia para aprovação pelo servidor", async () => {
    renderDetail(makeOrder({ status: "rascunho" }));
    await userEvent.click(await screen.findByRole("button", { name: "Enviar para aprovação" }));
    await waitFor(() => expect(server.count("POST", /\/submit$/u)).toBe(1));
  });

  it("pedido aprovado: quem cria compra pode receber a mercadoria", async () => {
    const onReceive = vi.fn();
    const order = makeOrder({ status: "aprovado" });
    renderDetail(order, { onReceive });
    await userEvent.click(await screen.findByRole("button", { name: "Receber mercadoria" }));
    expect(onReceive).toHaveBeenCalledWith(expect.objectContaining({ id: order.id }));
  });

  it("cancelar pede o motivo, explica o efeito e manda o motivo ao servidor", async () => {
    const order = makeOrder({ status: "rascunho" });
    renderDetail(order);
    await userEvent.click(await screen.findByRole("button", { name: "Cancelar pedido" }));
    const dialog = await screen.findByRole("dialog", { name: `Cancelar o pedido ${order.number}` });
    expect(within(dialog).getByText(/não pode mais ser recebido nem reaberto/u)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancelar pedido" }));
    expect(await within(dialog).findByText("Informe o motivo.")).toBeInTheDocument();
    expect(server.count("POST", /\/cancel$/u)).toBe(0);
    await userEvent.type(within(dialog).getByLabelText("Motivo"), "Fornecedor desistiu");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancelar pedido" }));
    await waitFor(() => expect(server.count("POST", /\/cancel$/u)).toBe(1));
    expect(server.last("POST", /\/cancel$/u)?.arg).toEqual({ reason: "Fornecedor desistiu" });
  });

  it("mostra o histórico do pedido na ordem que o servidor mandou", async () => {
    server.events = [
      { id: "e1", orderId: "o", kind: "criado", fromStatus: null, toStatus: "rascunho", details: {}, occurredAt: "2026-12-10T12:00:00.000Z", createdBy: "u" },
      { id: "e2", orderId: "o", kind: "recusado", fromStatus: "aguardando_aprovacao", toStatus: "rascunho", details: { reason: "Preço acima do combinado" }, occurredAt: "2026-12-11T12:00:00.000Z", createdBy: "u" },
    ];
    renderDetail(makeOrder({ status: "rascunho" }));
    const history = await screen.findByRole("list", { name: "Histórico do pedido" });
    const items = within(history).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Pedido criado");
    expect(items[1]).toHaveTextContent("Aprovação recusada");
    expect(items[1]).toHaveTextContent("Motivo: Preço acima do combinado");
  });

  it("recusar volta o pedido para rascunho com o motivo", async () => {
    const order = makeOrder({ status: "aguardando_aprovacao" });
    renderDetail(order);
    await userEvent.click(await screen.findByRole("button", { name: "Recusar" }));
    const dialog = await screen.findByRole("dialog", { name: `Recusar o pedido ${order.number}` });
    await userEvent.type(within(dialog).getByLabelText("Motivo"), "Rever o preço");
    await userEvent.click(within(dialog).getByRole("button", { name: "Recusar pedido" }));
    await waitFor(() => expect(server.count("POST", /\/reject$/u)).toBe(1));
    expect(server.last("POST", /\/reject$/u)?.arg).toEqual({ reason: "Rever o preço" });
  });

  it("pedido que não existe mais: avisa sem quebrar", async () => {
    server.failAlways("GET", /\/api\/purchases\/orders\/[^/]+$/u, apiError(404, "PURCHASE_ORDER_NOT_FOUND", "Pedido não encontrado."));
    renderPurchases(<OrderDetail orderId="00000000-0000-4000-8000-000000000999" onOpenChange={vi.fn()} onEdit={vi.fn()} onReceive={vi.fn()} />);
    expect(await screen.findByText("Pedido não encontrado")).toBeInTheDocument();
  });

  it("não tem violações de acessibilidade", async () => {
    const { container } = renderDetail(COM_TOTAL_DO_SERVIDOR);
    await screen.findByText("CX = 12 UN");
    await expectNoAxeViolations(container);
  });

  it("390 px: os itens viram cartões", async () => {
    setViewport(390);
    renderDetail(COM_TOTAL_DO_SERVIDOR);
    const list = await screen.findByRole("list", { name: "Itens do pedido" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });
});
