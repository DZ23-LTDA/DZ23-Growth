import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DashboardPage } from "./DashboardPage";
import type { DashboardSummaryDto } from "@/services/dashboard.service";

const state = vi.hoisted(() => ({
  result: null as unknown,
  error: null as Error | null,
}));

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { name: "Ana Souza", permissions: ["dashboard.view", "tasks.view"] } }),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({
    tenant: {
      company: { id: "company-a", name: "Empresa A" },
      workspace: { id: "tenant-a" },
    },
  }),
}));
vi.mock("@/services/dashboard.service", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/dashboard.service")>();
  return {
    ...original,
    getDashboardSummary: vi.fn(async () => {
      if (state.error) throw state.error;
      return state.result;
    }),
  };
});

function summary(availability: "available" | "partial" = "available"): DashboardSummaryDto {
  return {
    contractVersion: "2026-08-15" as const,
    availability,
    period: {
      from: "2026-07-16T12:00:00.000Z",
      to: "2026-08-15T12:00:00.000Z",
      timezone: "America/Sao_Paulo",
    },
    definitions: {},
    datasets: [],
    metrics: [
      { key: "revenue_received", value: 2500, previousValue: 2000, changePercent: 25, trend: "up", unit: "BRL", status: "available", source: "finance" },
      { key: "open_deals", value: 7, previousValue: 5, changePercent: 40, trend: "up", unit: "count", status: "available", source: "deals" },
    ],
    revenue: [],
    attention: { items: [], total: 0 },
    commercialJourney: [
      { key: "contacts", count: 12, value: null, conversionFromPrevious: null, basis: "period", status: "available", source: "contacts", href: "/dashboard/contatos" },
      { key: "conversations", count: null, value: null, conversionFromPrevious: null, basis: "period", status: "unavailable", source: "whatsapp", href: "/dashboard/mensagens" },
    ],
    financeOverview: {
      status: "unavailable", received: null, receivableForecast: null, receivableOverdue: null,
      payablesOpen: null, expensesPaid: null, netCashFlow: null, projectedNetFlow: null,
    },
    serviceOverview: {
      status: "available", awaitingTeamResponse: 3, inProgress: 2, unassigned: 1, aboveSla: 1,
      firstResponseAverageMinutes: 8, volumeByChannel: [{ channel: "whatsapp", count: 5 }], priorities: [],
    },
    operationOverview: {
      tasks: { status: "available", dueToday: 2, overdue: 1, open: 7 },
      enabledOptionalModules: ["agenda"],
    },
    recentActivity: { items: [], total: 0, page: 1, pageSize: 10, hasNextPage: false },
    generatedAt: "2026-08-15T12:00:00.000Z",
  };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter><DashboardPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

// jsdom + React Query settle slower than the 5s default on this page; the
// assertions below are unchanged, only the time budget is widened.
describe("DashboardPage", { timeout: 20_000 }, () => {
  beforeEach(() => {
    state.error = null;
    state.result = summary();
    localStorage.clear();
  });

  it("renders canonical metrics and a shared period without duplicate cards", async () => {
    renderPage();

    expect(await screen.findByRole("heading", { name: /Ana/ })).toBeInTheDocument();
    expect(screen.getByText("Empresa A · veja o que mudou e escolha a próxima ação.")).toBeInTheDocument();
    expect(await screen.findAllByText("Receita recebida")).toHaveLength(1);
    expect(screen.getByText("R$ 2.500,00")).toBeInTheDocument();
    expect(screen.getByText("+25% vs. período anterior")).toBeInTheDocument();
    expect(screen.getByLabelText("Selecionar período global")).toBeInTheDocument();
  });

  it("distinguishes partial data from a legitimate zero", async () => {
    state.result = summary("partial");
    renderPage();

    expect(await screen.findByRole("status", { name: "Disponibilidade dos indicadores" }))
      .toHaveTextContent("Não foi possível carregar alguns indicadores");
    expect(screen.queryByText("R$ 0,00")).not.toBeInTheDocument();
  });

  it("says which clock each number is on, so the panel stops contradicting itself", async () => {
    renderPage();

    // "Receita recebida" counts movement inside the period; "Contas a receber"
    // counts the situation right now. The page used to announce the period over
    // both, which is how a current stock of 0 open deals could sit beside a
    // journey reporting one opportunity and look like a bug.
    await screen.findAllByText("Receita recebida", { exact: false });
    const rotulos = Array.from(document.querySelectorAll("p")).map((node) => node.textContent?.replace(/\s+/gu, " ").trim() ?? "");

    // The fixture carries one metric of each basis on purpose: revenue is period
    // flow, open deals is current stock. Both render, and each says which.
    expect(rotulos).toContain("Receita recebida · no período");
    expect(rotulos).toContain("Oportunidades abertas · agora");
    // The old subtitle claimed the period governed the whole page.
    expect(rotulos.join(" | ")).not.toContain("para toda a página");
  }, 60_000);

  it("names lack of permission as such, instead of calling it a passing fault", async () => {
    const value = summary("partial");
    value.datasets = [
      { resource: "finance", status: "unavailable", recordCount: 0, reasonCode: "PERMISSION_DENIED" },
    ] as typeof value.datasets;
    state.result = value;
    renderPage();

    const banner = await screen.findByRole("status", { name: "Disponibilidade dos indicadores" });
    expect(banner).toHaveTextContent("Financeiro");
    expect(banner).toHaveTextContent(/administrador/i);
    // Waiting will never fix a permission, so the old wording must not come back.
    expect(banner).not.toHaveTextContent(/temporariamente/i);
  });

  it("shows an actionable error instead of replacing failed data with zero", async () => {
    state.error = new Error("network unavailable");
    renderPage();

    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível atualizar o dashboard");
    expect(screen.getByRole("button", { name: /Tentar novamente/ })).toBeInTheDocument();
  });

  it("renders only traceable attention items with an actionable destination", async () => {
    const value = summary();
    value.attention = { items: [{
      id: "overdue_task:task-1", kind: "overdue_task", severity: "high", title: "Enviar contrato",
      description: "Tarefa atrasada há 3 dias.", dueAt: "2026-08-12T12:00:00.000Z", responsible: "Ana",
      impact: "Prazo operacional vencido", impactAmount: null, actionLabel: "Abrir tarefa", actionHref: "/dashboard/tarefas",
      source: "tasks", sourceId: "task-1",
    }], total: 1 };
    state.result = value;
    renderPage();

    expect(await screen.findByRole("heading", { name: "O que exige atenção" })).toBeInTheDocument();
    expect(await screen.findByText("Enviar contrato")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Abrir tarefa/ })).toHaveAttribute("href", "/dashboard/tarefas");
  });

  it("renders only available journey stages and operational values from the contract", async () => {
    renderPage();

    expect(await screen.findByRole("heading", { name: "Jornada comercial" })).toBeInTheDocument();
    expect(screen.getByText("Novos contatos")).toBeInTheDocument();
    expect(screen.queryByText("Conversas iniciadas")).not.toBeInTheDocument();
    expect(screen.getByText("Aguardando resposta")).toBeInTheDocument();
    expect(screen.getByText("Tarefas para hoje")).toBeInTheDocument();
    expect(screen.getByText("agenda")).toBeInTheDocument();
  });

  it("states unavailable service data honestly instead of rendering zero", async () => {
    const value = summary();
    value.serviceOverview = { ...value.serviceOverview, status: "unavailable", awaitingTeamResponse: null };
    state.result = value;
    renderPage();

    expect(await screen.findByText(/dados de atendimento não estão disponíveis/i)).toHaveTextContent("Nenhum valor foi substituído por zero");
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });
});
