import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { OrdersList } from "./OrdersList";
import { apiError, fakeApi, installFake, makeOrder, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

const RASCUNHO = makeOrder({ status: "rascunho", totalCents: 123456 });
const AGUARDANDO = makeOrder({ status: "aguardando_aprovacao", totalCents: 50000 });
const APROVADO = makeOrder({ status: "aprovado", totalCents: 80000 });

function renderList(props: Partial<Parameters<typeof OrdersList>[0]> = {}) {
  return renderPurchases(<OrdersList onOpen={vi.fn()} {...props} />);
}

describe("OrdersList — pedidos de compra com contadores do servidor (F5-F1)", () => {
  beforeEach(() => {
    server = newFake({ orders: [RASCUNHO, AGUARDANDO, APROVADO] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("mostra o total e a situação como o servidor devolveu, sem somar nada", async () => {
    renderList();
    const table = await screen.findByRole("table", { name: "Pedidos de compra" });
    expect(within(table).getByText(/R\$\s*1\.234,56/u)).toBeInTheDocument();
    expect(within(table).getByText("Aguardando aprovação")).toBeInTheDocument();
    expect((await within(table).findAllByText("Moinho Sul")).length).toBe(3);
  });

  it("os contadores por situação são os do servidor e o filtro pede só aquela situação", async () => {
    renderList();
    const group = await screen.findByRole("group", { name: "Pedidos por situação" });
    expect(within(group).getByRole("button", { name: "Rascunho (1)" })).toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Aguardando aprovação (1)" })).toBeInTheDocument();
    await userEvent.click(within(group).getByRole("button", { name: "Aprovado (1)" }));
    await waitFor(() => expect(server.last("GET", /\/api\/purchases\/orders$/u)?.arg).toMatchObject({ query: { status: "aprovado" } }));
    expect(await screen.findByRole("button", { name: "Aprovado (1)", pressed: true })).toBeInTheDocument();
  });

  it("G-22: os contadores são os que o servidor mandou, mesmo diferentes das linhas da página", async () => {
    server.countersOverride = { rascunho: 4, aguardando_aprovacao: 9, aprovado: 7, parcialmente_recebido: 2, recebido: 11, cancelado: 3 };
    renderList();
    const group = await screen.findByRole("group", { name: "Pedidos por situação" });
    expect(within(group).getByRole("button", { name: "Aprovado (7)" })).toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Aguardando aprovação (9)" })).toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Recebido (11)" })).toBeInTheDocument();
  });

  it("P-d: com mais de 50 pedidos, a lista pagina pelo servidor (Próxima pede o deslocamento 50)", async () => {
    server.orders = Array.from({ length: 120 }, (_, index) => makeOrder({ status: "rascunho", number: `PC-${String(index + 1).padStart(6, "0")}` }));
    renderList();
    await screen.findByRole("table", { name: "Pedidos de compra" });
    expect(server.last("GET", /\/api\/purchases\/orders$/u)?.arg).toMatchObject({ query: { limit: 50, offset: 0 } });
    expect(screen.getByText("Página 1 de 3")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Próxima" }));
    await waitFor(() => expect(server.last("GET", /\/api\/purchases\/orders$/u)?.arg).toMatchObject({ query: { limit: 50, offset: 50 } }));
    expect(await screen.findByText("PC-000051")).toBeInTheDocument();
    expect(screen.getByText("Página 2 de 3")).toBeInTheDocument();
  });

  it("P-d: trocar a situação volta para a primeira página", async () => {
    server.orders = Array.from({ length: 60 }, () => makeOrder({ status: "aprovado" }));
    renderList();
    await screen.findByText("Página 1 de 2");
    await userEvent.click(screen.getByRole("button", { name: "Próxima" }));
    await screen.findByText("Página 2 de 2");
    await userEvent.click(screen.getByRole("button", { name: "Aprovado (60)" }));
    await waitFor(() => expect(server.last("GET", /\/api\/purchases\/orders$/u)?.arg).toMatchObject({ query: { status: "aprovado", offset: 0 } }));
  });

  it("abre o pedido pelo botão Abrir", async () => {
    const onOpen = vi.fn();
    renderList({ onOpen });
    await userEvent.click(await screen.findByRole("button", { name: `Abrir o pedido ${RASCUNHO.number}` }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: RASCUNHO.id }));
  });

  it("sem pedidos: explica o passo seguinte e oferece Novo pedido", async () => {
    server.orders = [];
    const onNew = vi.fn();
    renderList({ onNew });
    expect(await screen.findByText("Nenhum pedido de compra ainda")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Novo pedido" }));
    expect(onNew).toHaveBeenCalled();
  });

  it("erro do servidor: mostra a mensagem e deixa tentar de novo", async () => {
    server.failNext("GET", /\/api\/purchases\/orders$/u, apiError(500, "INTERNAL", "O servidor falhou ao listar os pedidos."));
    renderList();
    expect(await screen.findByText("Não foi possível carregar os pedidos")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Tentar de novo/u }));
    expect(await screen.findByRole("table", { name: "Pedidos de compra" })).toBeInTheDocument();
  });

  it("sem permissão (403 do servidor): mostra o estado de acesso negado", async () => {
    server.failAlways("GET", /\/api\/purchases\/orders$/u, apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."));
    renderList();
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
  });

  it("390 px vira lista de cartões, sem tabela", async () => {
    setViewport(390);
    renderList();
    const list = await screen.findByRole("list", { name: "Pedidos de compra" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("não tem violações de acessibilidade", async () => {
    const { container } = renderList();
    await screen.findByRole("table", { name: "Pedidos de compra" });
    await expectNoAxeViolations(container);
  });
});
