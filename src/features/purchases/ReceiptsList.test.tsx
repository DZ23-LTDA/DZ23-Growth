import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { ReceiptsList } from "./ReceiptsList";
import { FORNECEDOR_A, FORNECEDOR_B, apiError, fakeApi, installFake, makeReceipt, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

function renderList(onOpen = vi.fn()) {
  return renderPurchases(<ReceiptsList onOpen={onOpen} />);
}

describe("ReceiptsList — recebimentos de mercadoria (F5-F1, auditoria O7)", () => {
  beforeEach(() => {
    server = newFake({ receipts: [makeReceipt({ status: "em_conferencia", totalCostCents: 12000 })] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("G-23: mostra o custo da entrada do servidor e a situação", async () => {
    renderList();
    const table = await screen.findByRole("table", { name: "Recebimentos" });
    expect(within(table).getByText(/R\$\s*120,00/u)).toBeInTheDocument();
    expect(within(table).getByText("Em conferência")).toBeInTheDocument();
  });

  it("G-23: sem recebimentos, explica o passo seguinte", async () => {
    server.receipts = [];
    renderList();
    expect(await screen.findByText("Nenhum recebimento ainda")).toBeInTheDocument();
    expect(screen.getByText(/Receber mercadoria/u)).toBeInTheDocument();
  });

  it("G-24: filtro sem resultado diz que é o filtro e oferece Limpar filtro", async () => {
    renderList();
    await screen.findByRole("table", { name: "Recebimentos" });
    await userEvent.click(screen.getByRole("button", { name: "Confirmados" }));
    expect(await screen.findByText("Nenhum recebimento nesta situação")).toBeInTheDocument();
    expect(screen.queryByText("Nenhum recebimento ainda")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Limpar filtro" }));
    expect(await screen.findByRole("button", { name: "Todos", pressed: true })).toBeInTheDocument();
    const table = await screen.findByRole("table", { name: "Recebimentos" });
    expect(within(table).getByText("Em conferência")).toBeInTheDocument();
  });

  it("G-15: dois recebimentos do mesmo dia têm nomes de botão diferentes para o leitor de tela", async () => {
    server.receipts = [
      makeReceipt({ supplierPartyId: FORNECEDOR_A, createdAt: "2026-12-11T12:00:00.000Z" }),
      makeReceipt({ supplierPartyId: FORNECEDOR_B, createdAt: "2026-12-11T15:00:00.000Z" }),
    ];
    renderList();
    const table = await screen.findByRole("table", { name: "Recebimentos" });
    await within(table).findAllByText("Moinho Sul");
    const names = within(table).getAllByRole("button", { name: /Abrir o recebimento/u }).map((button) => button.getAttribute("aria-label"));
    expect(new Set(names).size).toBe(2);
    expect(within(table).getByRole("button", { name: /Abrir o recebimento de 11\/12\/2026 — Granja Leste/u })).toBeInTheDocument();
  });

  it("G-10: recebimento criado às 22:30 de Brasília aparece no dia certo", async () => {
    server.receipts = [makeReceipt({ createdAt: "2026-12-31T01:30:00.000Z" })];
    renderList();
    const table = await screen.findByRole("table", { name: "Recebimentos" });
    expect(within(table).getByText("30/12/2026")).toBeInTheDocument();
  });

  it("P-d: com mais de 50 recebimentos, pagina pelo servidor", async () => {
    server.receipts = Array.from({ length: 70 }, () => makeReceipt());
    renderList();
    await screen.findByText("Página 1 de 2");
    await userEvent.click(screen.getByRole("button", { name: "Próxima" }));
    await waitFor(() => expect(server.last("GET", /\/api\/purchases\/receipts$/u)?.arg).toMatchObject({ query: { limit: 50, offset: 50 } }));
    expect(await screen.findByText("Página 2 de 2")).toBeInTheDocument();
  });

  it("G-23: erro do servidor: mensagem e Tentar de novo", async () => {
    server.failNext("GET", /\/api\/purchases\/receipts$/u, apiError(500, "INTERNAL", "Falhou."));
    renderList();
    expect(await screen.findByText("Não foi possível carregar os recebimentos")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Tentar de novo/u }));
    expect(await screen.findByRole("table", { name: "Recebimentos" })).toBeInTheDocument();
  });

  it("G-23: sem permissão (403): estado de acesso negado", async () => {
    server.failAlways("GET", /\/api\/purchases\/receipts$/u, apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."));
    renderList();
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
  });

  it("G-23: 390 px vira cartões, sem tabela", async () => {
    setViewport(390);
    renderList();
    const list = await screen.findByRole("list", { name: "Recebimentos" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("G-23: não tem violações de acessibilidade", async () => {
    const { container } = renderList();
    await screen.findByRole("table", { name: "Recebimentos" });
    await expectNoAxeViolations(container);
  });
});
