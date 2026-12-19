import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { QuotationsList } from "./QuotationsList";
import { apiError, fakeApi, installFake, makeQuotation, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;
const COTACAO = makeQuotation();

function renderList(props: Partial<Parameters<typeof QuotationsList>[0]> = {}) {
  return renderPurchases(<QuotationsList onOpen={vi.fn()} {...props} />);
}

describe("QuotationsList — cotações (F5-F1, auditoria O7)", () => {
  beforeEach(() => {
    server = newFake({ quotations: [COTACAO] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("G-23: mostra quantos fornecedores responderam e abre a cotação", async () => {
    const onOpen = vi.fn();
    renderList({ onOpen });
    const table = await screen.findByRole("table", { name: "Cotações" });
    expect(within(table).getByText("2 de 2 responderam")).toBeInTheDocument();
    await userEvent.click(within(table).getByRole("button", { name: /Abrir a cotação/u }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: COTACAO.id }));
  });

  it("G-23: sem cotações, explica e oferece Nova cotação", async () => {
    server.quotations = [];
    const onNew = vi.fn();
    renderList({ onNew });
    expect(await screen.findByText("Nenhuma cotação ainda")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Nova cotação" }));
    expect(onNew).toHaveBeenCalled();
  });

  it("G-24: filtro sem resultado diz que é o filtro e oferece Limpar filtro", async () => {
    renderList();
    await screen.findByRole("table", { name: "Cotações" });
    await userEvent.click(screen.getByRole("button", { name: "Canceladas" }));
    expect(await screen.findByText("Nenhuma cotação nesta situação")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Limpar filtro" }));
    expect(await screen.findByRole("button", { name: "Todas", pressed: true })).toBeInTheDocument();
  });

  it("P-d: com mais de 50 cotações, pagina pelo servidor", async () => {
    server.quotations = Array.from({ length: 51 }, () => makeQuotation());
    renderList();
    await screen.findByText("Página 1 de 2");
    await userEvent.click(screen.getByRole("button", { name: "Próxima" }));
    await waitFor(() => expect(server.last("GET", /\/api\/purchases\/quotations$/u)?.arg).toMatchObject({ query: { limit: 50, offset: 50 } }));
  });

  it("G-23: erro do servidor: mensagem e Tentar de novo", async () => {
    server.failNext("GET", /\/api\/purchases\/quotations$/u, apiError(500, "INTERNAL", "Falhou."));
    renderList();
    expect(await screen.findByText("Não foi possível carregar as cotações")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Tentar de novo/u }));
    expect(await screen.findByRole("table", { name: "Cotações" })).toBeInTheDocument();
  });

  it("G-23: sem permissão (403): estado de acesso negado", async () => {
    server.failAlways("GET", /\/api\/purchases\/quotations$/u, apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."));
    renderList();
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
  });

  it("G-23: 390 px vira cartões, sem tabela", async () => {
    setViewport(390);
    renderList();
    const list = await screen.findByRole("list", { name: "Cotações" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("G-23: não tem violações de acessibilidade", async () => {
    const { container } = renderList();
    await screen.findByRole("table", { name: "Cotações" });
    await expectNoAxeViolations(container);
  });
});
