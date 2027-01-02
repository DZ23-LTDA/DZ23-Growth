import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, renderWithProviders, routeApi } from "@/test/parties";

import { SalesReportSection } from "./SalesReportSection";

import type { SalesReport } from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const mocked = apiMock(api);
const PERIOD = { from: "2026-12-01", to: "2026-12-02" };

function makeReport(overrides: Partial<SalesReport> = {}): SalesReport {
  return {
    from: PERIOD.from,
    to: PERIOD.to,
    groupBy: "dia",
    kind: "venda",
    totals: { count: 3, grossCents: 125_050, discountCents: 5_050, netCents: 120_000, averageTicketCents: 40_000, receivableOpenCents: 80_000, receivedCents: 40_000 },
    groups: [
      { key: "2026-12-01", label: "01/12/2026", count: 2, netCents: 90_000 },
      { key: "2026-12-02", label: "02/12/2026", count: 1, netCents: 30_000 },
    ],
    reconciliation: { salesNetCents: 120_000, receivablesCents: 120_000, differenceCents: 0 },
    restricted: false,
    generatedAt: "2026-12-02T12:00:00.000Z",
    source: "vendas confirmadas + contas a receber vinculadas",
    ...overrides,
  };
}

const state = vi.hoisted(() => ({ report: null as unknown, late: null as unknown, calls: [] as Array<Record<string, unknown>> }));

function routes() {
  routeApi(mocked, {
    get: (path, options) => {
      if (path === "/api/sales/reports/summary") {
        state.calls.push(((options as { query?: Record<string, unknown> })?.query) ?? {});
        if (state.report instanceof Error) throw state.report;
        return ok(state.report ?? makeReport());
      }
      if (path === "/api/sales/late-charges") {
        if (state.late instanceof Error) throw state.late;
        return ok(state.late ?? { items: [], count: 0, totalCents: 0, next: null });
      }
      if (path === "/api/sales/reports/summary.csv") return new Blob(["﻿Grupo;Vendas;Valor líquido (R$)\r\n"], { type: "text/csv" });
      throw new Error(`GET inesperado ${path}`);
    },
  });
}

function renderSection() {
  return renderWithProviders(<SalesReportSection initialPeriod={PERIOD} />);
}

async function metric(name: string) {
  return screen.findByRole("group", { name });
}

describe("SalesReportSection — vendas no relatório (F2-G8)", () => {
  beforeEach(() => {
    for (const fn of Object.values(mocked)) fn.mockReset();
    state.report = null;
    state.late = null;
    state.calls = [];
    routes();
  });

  it("imposto cobrado à parte aparece só quando houve, fora do valor líquido (R27)", async () => {
    const { unmount } = renderWithProviders(<SalesReportSection initialPeriod={PERIOD} />);
    await metric("Valor líquido");
    expect(screen.queryByText("Impostos cobrados à parte")).not.toBeInTheDocument();
    unmount();
    const base = makeReport();
    state.report = makeReport({ totals: { ...base.totals, taxesOnTopCents: 8_610 } });
    renderWithProviders(<SalesReportSection initialPeriod={PERIOD} />);
    expect((await screen.findByText("Impostos cobrados à parte")).parentElement).toHaveTextContent(/86,10/u);
  });

  it("juros e multas de vendas com CBS e IBS: aparecem só quando houve, com o total do período (R27)", async () => {
    state.late = { items: [{ receivedOn: "2027-01-20", documentId: "d1", documentNumber: "V-7", description: "Venda 7", amountCents: 1_234 }], count: 1, totalCents: 1_234, next: null };
    renderWithProviders(<SalesReportSection initialPeriod={PERIOD} />);
    const lista = await screen.findByRole("region", { name: "Juros e multas para o contador" });
    expect(lista).toHaveTextContent(/V-7/u);
    expect(lista).toHaveTextContent(/12,34/u);
  });

  it("total líquido da seção é exatamente totals.netCents, com a fonte declarada", async () => {
    renderSection();
    const net = await metric("Valor líquido");
    expect(net).toHaveTextContent("R$ 1.200,00");
    expect(within(net).getByTitle("Fonte: vendas confirmadas e contas a receber")).toBeInTheDocument();
    expect(await metric("Vendas")).toHaveTextContent("3");
    expect(await metric("Ticket médio")).toHaveTextContent("R$ 400,00");
    expect(await metric("Descontos")).toHaveTextContent("R$ 50,50");
    expect(await metric("A receber em aberto")).toHaveTextContent("R$ 800,00");
    expect(await metric("Recebido")).toHaveTextContent("R$ 400,00");
    expect(screen.getByText("Fonte: vendas confirmadas e contas a receber")).toBeInTheDocument();
    expect(state.calls[0]).toMatchObject({ from: "2026-12-01", to: "2026-12-02", groupBy: "dia", kind: "venda" });
  });

  it("reconciliação ≠ 0 aparece como alerta visível com os dois lados e a diferença", async () => {
    state.report = makeReport({ reconciliation: { salesNetCents: 120_000, receivablesCents: 119_999, differenceCents: 1 } });
    renderSection();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("As vendas e as contas a receber não batem");
    expect(alert).toHaveTextContent("R$ 0,01");
    expect(alert).toHaveTextContent("R$ 1.200,00");
    expect(alert).toHaveTextContent("R$ 1.199,99");
    expect(within(alert).getByRole("link", { name: /Financeiro/ })).toHaveAttribute("href", "/dashboard/financeiro");
  });

  it("reconciliação 0: diz que bate, sem alerta", async () => {
    renderSection();
    expect(await screen.findByText(/Vendas e contas a receber batem/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sem acesso às contas a receber: '—' restrito nas colunas de recebíveis, nunca zero", async () => {
    state.report = makeReport({
      totals: { count: 3, grossCents: 125_050, discountCents: 5_050, netCents: 120_000, averageTicketCents: 40_000, receivableOpenCents: null, receivedCents: null },
      reconciliation: { salesNetCents: 120_000, receivablesCents: null, differenceCents: null },
      restricted: true,
    });
    renderSection();
    for (const name of ["A receber em aberto", "Recebido"]) {
      const group = await metric(name);
      expect(group).toHaveTextContent("—");
      expect(group).toHaveTextContent("Restrito ao seu perfil");
      expect(group).not.toHaveTextContent("R$ 0,00");
    }
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/conferência com as contas a receber não aparece para o seu perfil/i)).toBeInTheDocument();
    expect(await metric("Valor líquido")).toHaveTextContent("R$ 1.200,00");
  });

  it("gráfico tem tabela equivalente com os mesmos números e o total", async () => {
    renderSection();
    const table = await screen.findByRole("table", { name: "Vendas por dia" });
    const rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("01/12/2026");
    expect(rows[1]).toHaveTextContent("R$ 900,00");
    expect(rows[2]).toHaveTextContent("R$ 300,00");
    expect(within(table).getByText("Total")).toBeInTheDocument();
    expect(within(table).getAllByText("R$ 1.200,00").length).toBeGreaterThan(0);
  });

  it("trocar o agrupamento pede de novo ao servidor (vendedor)", async () => {
    const user = userEvent.setup();
    renderSection();
    await metric("Valor líquido");
    await user.selectOptions(screen.getByLabelText("Agrupar por"), "vendedor");
    await waitFor(() => expect(state.calls.at(-1)).toMatchObject({ groupBy: "vendedor" }));
  });

  it("período invertido: avisa no campo e não consulta", async () => {
    const user = userEvent.setup();
    renderSection();
    await metric("Valor líquido");
    const before = state.calls.length;
    const from = screen.getByLabelText("De");
    await user.clear(from);
    await user.type(from, "2026-12-20");
    expect(await screen.findByText("A data inicial vem depois da final.")).toBeInTheDocument();
    expect(from).toHaveAttribute("aria-invalid", "true");
    expect(state.calls.length).toBe(before);
  });

  it("exportar CSV baixa o arquivo do servidor com o mesmo período e agrupamento", async () => {
    const user = userEvent.setup();
    const createUrl = vi.fn(() => "blob:relatorio");
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderSection();
    await metric("Valor líquido");
    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(mocked.get).toHaveBeenCalledWith("/api/sales/reports/summary.csv", expect.objectContaining({
      query: { from: "2026-12-01", to: "2026-12-02", groupBy: "dia", kind: "venda" },
      responseType: "blob",
    }));
    click.mockRestore();
  });

  it("sem vendas no período: zero real e explicação, não erro", async () => {
    state.report = makeReport({
      totals: { count: 0, grossCents: 0, discountCents: 0, netCents: 0, averageTicketCents: 0, receivableOpenCents: 0, receivedCents: 0 },
      groups: [],
      reconciliation: { salesNetCents: 0, receivablesCents: 0, differenceCents: 0 },
    });
    renderSection();
    expect(await screen.findByText("Nenhuma venda confirmada neste período")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ir para Vendas" })).toHaveAttribute("href", "/dashboard/vendas");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("erro do servidor (período longo): mostra a mensagem dele e 'Tentar de novo'", async () => {
    state.report = apiError(422, "SALES_REPORT_PERIOD_TOO_LONG", "Escolha um período de até 366 dias.");
    renderSection();
    expect(await screen.findByText("Escolha um período de até 366 dias.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("sem permissão de vendas (403): estado próprio, sem derrubar a página", async () => {
    state.report = apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso");
    renderSection();
    expect(await screen.findByText(/Seu perfil não inclui o relatório de vendas/)).toBeInTheDocument();
  });

  it("acessibilidade (axe) com dados, com alerta e restrito", async () => {
    state.report = makeReport({ reconciliation: { salesNetCents: 120_000, receivablesCents: 119_000, differenceCents: 1_000 } });
    const { container } = renderSection();
    await screen.findByRole("alert");
    await expectNoAxeViolations(container);
  });
});
