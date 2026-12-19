import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { ServiceOrdersList } from "./ServiceOrdersList";
import { CUSTOMER_2_ID, ORDER_2_ID, TECHNICIAN, TECHNICIAN_NAME, installFake, makeOrder, newFake, renderOs, type FakeServiceOrders, type OsApiMock } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as OsApiMock;
let fake: FakeServiceOrders;

function renderList(access: FakeAccessOptions = {}) {
  mocks.access.options = access;
  return renderOs(<ServiceOrdersList />);
}

const listGets = () => mockedApi.get.mock.calls.filter((call) => call[0] === "/api/service-orders");
const lastQuery = () => ((listGets().at(-1)?.[1] as { query?: Record<string, unknown> } | undefined)?.query ?? {});

function twoOrders(): FakeServiceOrders {
  return newFake({
    orders: [
      makeOrder({ status: "em_execucao" }),
      makeOrder({ id: ORDER_2_ID, number: "OS-000002", status: "concluida", customerPartyId: CUSTOMER_2_ID, technicianMemberId: "membro-ana", totalCents: 4200 }),
    ],
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  mocks.access.options = {};
  fake = twoOrders();
  installFake(mockedApi, fake);
});

describe("ServiceOrdersList — ordens de serviço (F5-E5)", () => {
  it("lista número, cliente, estado e o total do servidor", async () => {
    renderList();
    const table = await screen.findByRole("table", { name: "Ordens de serviço" });
    const first = within(table).getByRole("row", { name: /OS-000001/u });
    expect(within(first).getByText("Maria Souza")).toBeInTheDocument();
    expect(within(first).getByText("Em execução")).toBeInTheDocument();
    expect(within(first).getByText("R$ 313,37")).toBeInTheDocument();
    const second = within(table).getByRole("row", { name: /OS-000002/u });
    expect(within(second).getByText("Padaria Estrela")).toBeInTheDocument();
    expect(within(second).getByText("R$ 42,00")).toBeInTheDocument();
    expect(within(first).getByRole("link", { name: "Abrir OS-000001" })).toHaveAttribute("href", "/dashboard/ordens-de-servico/aaaaaaaa-0000-4000-8000-000000000001");
  });

  it("os contadores por estado são os do servidor", async () => {
    renderList();
    const summary = await screen.findByRole("group", { name: "Resumo por estado" });
    expect(summary).toHaveTextContent(/Em execução\s*1/u);
    expect(summary).toHaveTextContent(/Concluídas\s*1/u);
    expect(summary).toHaveTextContent(/Abertas\s*0/u);
  });

  it("o filtro de estado pede só aquele estado ao servidor e pode ser limpo", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByRole("table", { name: "Ordens de serviço" });
    const filters = screen.getByRole("group", { name: "Filtros" });
    await user.click(within(filters).getByRole("button", { name: "Concluídas" }));
    await waitFor(() => expect(lastQuery().status).toBe("concluida"));
    expect(within(filters).getByRole("button", { name: "Concluídas" })).toHaveAttribute("aria-pressed", "true");
    await user.click(within(filters).getByRole("button", { name: "Limpar filtros" }));
    await waitFor(() => expect(lastQuery().status).toBeUndefined());
  });

  it("P-b: filtra por técnico (pelo nome), cliente e período", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByRole("table", { name: "Ordens de serviço" });
    // P-b: o filtro de técnico é pelo nome (a lista vem do servidor); a consulta leva o id.
    const technician = screen.getByLabelText("Técnico");
    await within(technician).findByRole("option", { name: TECHNICIAN_NAME });
    await user.selectOptions(technician, TECHNICIAN_NAME);
    await waitFor(() => expect(lastQuery().technicianMemberId).toBe(TECHNICIAN));
    fireEvent.change(screen.getByLabelText("Criadas a partir de"), { target: { value: "2026-12-01" } });
    await waitFor(() => expect(lastQuery().from).toBe("2026-12-01"));
    fireEvent.change(screen.getByLabelText("Criadas até"), { target: { value: "2026-12-31" } });
    await waitFor(() => expect(lastQuery().to).toBe("2026-12-31"));
    // Cliente: busca por nome e escolhe.
    await user.type(screen.getByLabelText("Cliente"), "Padaria");
    await user.click(await screen.findByRole("button", { name: /Padaria Estrela/u }));
    await waitFor(() => expect(lastQuery().customerPartyId).toBe(CUSTOMER_2_ID));
  });

  it("sem nenhuma OS mostra o vazio com o passo seguinte", async () => {
    fake.orders = [];
    renderList();
    expect(await screen.findByRole("heading", { name: "Nenhuma ordem de serviço ainda" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Abrir a primeira OS" })).toBeInTheDocument();
  });

  it("sem permissão para criar, não oferece 'Nova OS'", async () => {
    renderList({ denyActions: [["service_orders", "create"]] });
    await screen.findByRole("table", { name: "Ordens de serviço" });
    expect(screen.queryByRole("button", { name: "Nova OS" })).toBeNull();
  });

  it("sem permissão para ver, mostra acesso negado e nem consulta o servidor", async () => {
    renderList({ deny: ["service_orders"] });
    expect(await screen.findByText(/não inclui as ordens de serviço/u)).toBeInTheDocument();
    expect(listGets()).toHaveLength(0);
  });

  it("erro do servidor mostra a mensagem e 'Tentar de novo'", async () => {
    const user = userEvent.setup();
    fake.forced.set("GET /api/service-orders", () => { throw apiError(500, "INTERNAL", "Falha SINTETICA no servidor."); });
    renderList();
    expect(await screen.findByRole("heading", { name: "Não foi possível carregar as ordens de serviço" })).toBeInTheDocument();
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("table", { name: "Ordens de serviço" })).toBeInTheDocument();
  });

  it("'Nova OS' abre o formulário", async () => {
    const user = userEvent.setup();
    renderList();
    await user.click(await screen.findByRole("button", { name: "Nova OS" }));
    expect(await screen.findByRole("dialog", { name: "Nova ordem de serviço" })).toBeInTheDocument();
  });

  it("em 390 px a tabela vira cartões, sem rolagem lateral", async () => {
    setViewport(390);
    renderList();
    const list = await screen.findByRole("list", { name: "Ordens de serviço" });
    expect(screen.queryByRole("table")).toBeNull();
    const card = within(list).getByRole("article", { name: "OS-000001" });
    expect(within(card).getByText("R$ 313,37")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "Abrir OS-000001" })).toBeInTheDocument();
  });

  it("sem violações de acessibilidade na tabela, nos cartões e nos estados", async () => {
    const wide = renderList();
    await screen.findByRole("table", { name: "Ordens de serviço" });
    await expectNoAxeViolations(wide.container);
    wide.unmount();

    setViewport(390);
    const narrow = renderList();
    await screen.findByRole("list", { name: "Ordens de serviço" });
    await expectNoAxeViolations(narrow.container);
    narrow.unmount();

    fake.orders = [];
    const empty = renderList();
    await screen.findByRole("heading", { name: "Nenhuma ordem de serviço ainda" });
    await expectNoAxeViolations(empty.container);
  });
});
