import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, renderWithProviders, routeApi } from "@/test/parties";

import { PartyReceivablesList } from "./PartyReceivablesList";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mocked = apiMock(api);
const PARTY = "11111111-1111-4111-8111-111111111111";

function title(index: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `f${index}`, description: `Venda nº 12 · parcela ${index}/21`, amountCents: 1000 + index, paidCents: 0, openCents: 1000 + index,
    dueDate: "2026-12-10", status: "aberta", origin: "venda", saleId: "venda-12", saleNumber: 12, installment: index, installments: 21,
    ...overrides,
  };
}

const state = vi.hoisted(() => ({ error: null as unknown, queries: [] as Array<Record<string, unknown>> }));

function routes() {
  routeApi(mocked, {
    get: (path, options) => {
      if (path !== `/api/parties/${PARTY}/receivables`) throw new Error(`GET inesperado ${path}`);
      const query = ((options as { query?: Record<string, unknown> })?.query) ?? {};
      state.queries.push(query);
      if (state.error) throw state.error;
      if (query.page === 2) return ok({ items: [title(21, { origin: "manual", saleId: null, saleNumber: null, description: "Aluguel", status: "paga", openCents: 0, paidCents: 1021 })], total: 21, page: 2, pageSize: 20 });
      return ok({ items: Array.from({ length: 20 }, (_, i) => title(i + 1)), total: 21, page: 1, pageSize: 20 });
    },
  });
}

describe("PartyReceivablesList — títulos a receber da pessoa (F2-FIX7 na ficha, F2-G8)", () => {
  beforeEach(() => {
    for (const fn of Object.values(mocked)) fn.mockReset();
    state.error = null;
    state.queries = [];
    routes();
  });

  it("lê a rota da pessoa (paginada) e liga cada título da venda ao detalhe da venda", async () => {
    renderWithProviders(<PartyReceivablesList partyId={PARTY} allowed />);
    const list = await screen.findByRole("list", { name: "Contas a receber deste cadastro" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(20);
    const links = within(list).getAllByRole("link", { name: "Venda nº 12" });
    expect(links[0]).toHaveAttribute("href", "/dashboard/vendas?documento=venda-12");
    expect(within(list).getAllByText("R$ 10,01").length).toBeGreaterThan(0);
    expect(state.queries[0]).toMatchObject({ page: 1, pageSize: 20 });
    expect(screen.getByText("20 de 21 títulos")).toBeInTheDocument();
  });

  it("'Carregar mais' traz a página seguinte e o título sem venda não tem link", async () => {
    const user = userEvent.setup();
    renderWithProviders(<PartyReceivablesList partyId={PARTY} allowed />);
    await user.click(await screen.findByRole("button", { name: "Carregar mais" }));
    const list = screen.getByRole("list", { name: "Contas a receber deste cadastro" });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(21));
    const last = within(list).getAllByRole("listitem").at(-1)!;
    expect(last).toHaveTextContent("Aluguel");
    expect(last).toHaveTextContent("Paga");
    expect(within(last).queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: "Carregar mais" })).toBeNull();
  });

  it("sem acesso às contas a receber: nada é pedido", () => {
    renderWithProviders(<PartyReceivablesList partyId={PARTY} allowed={false} />);
    expect(screen.getByText(/Seu perfil não inclui contas a receber/)).toBeInTheDocument();
    expect(mocked.get).not.toHaveBeenCalled();
  });

  it("perfil que só vê parte das contas (403 do servidor): explica, sem mostrar erro genérico", async () => {
    state.error = apiError(403, "ACCESS_OWN_ONLY", "Os títulos a receber de um cliente só aparecem para quem vê todas as contas a receber.");
    renderWithProviders(<PartyReceivablesList partyId={PARTY} allowed />);
    expect(await screen.findByText("Os títulos a receber de um cliente só aparecem para quem vê todas as contas a receber.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Tentar de novo" })).toBeNull();
  });

  it("falha passageira: 'Tentar de novo'", async () => {
    state.error = apiError(503, "SERVICE_UNAVAILABLE", "Fora do ar");
    renderWithProviders(<PartyReceivablesList partyId={PARTY} allowed />);
    expect(await screen.findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("vazio: frase clara", async () => {
    mocked.get.mockResolvedValue(ok({ items: [], total: 0, page: 1, pageSize: 20 }));
    renderWithProviders(<PartyReceivablesList partyId={PARTY} allowed />);
    expect(await screen.findByText("Nenhuma conta a receber ligada a este cadastro.")).toBeInTheDocument();
  });

  it("acessibilidade (axe)", async () => {
    const { container } = renderWithProviders(<PartyReceivablesList partyId={PARTY} allowed />);
    await screen.findByRole("list", { name: "Contas a receber deste cadastro" });
    await expectNoAxeViolations(container);
  });
});
