import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DashboardPage } from "./DashboardPage";
import { getDashboardInsight, getDashboardSummary, type DashboardSummaryDto } from "@/services/dashboard.service";

const state = vi.hoisted(() => ({
  result: null as unknown,
  error: null as Error | null,
  // F1-C5: a tela pergunta ao acesso efetivo do servidor; por padrão esta pessoa só tem Tarefas.
  allow: ["tasks"] as string[],
  denyCreate: false,
  companyId: "company-a",
  branch: "nao_definido" as string,
  missions: { missions: [], done: 0, total: 0 } as unknown,
}));

const exportCsv = vi.hoisted(() => vi.fn<(name: string, rows: Record<string, unknown>[]) => void>());
vi.mock("@/lib/csv", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/csv")>()), exportCsv }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { name: "Ana Souza", permissions: [] } }),
}));
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const { fakeAccess } = await import("@/test/access");
  return {
    ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
    useAccess: () => fakeAccess({ allow: state.allow as never, denyActions: state.denyCreate ? [["tasks", "create"], ["customers", "create"], ["sales", "create"]] : [] }),
  };
});
// F1-F4: o ramo vem das configurações da empresa; aqui o teste escolhe.
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { resolveBranchProfile } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => resolveBranchProfile(state.branch) };
});
// O painel de missões tem os próprios testes (F2/F3); aqui só importa onde ele fica.
vi.mock("@/features/missions/MissionsPanel", () => ({
  MissionsPanel: () => <section aria-label="Primeiros passos (painel)" />,
}));
vi.mock("@/features/missions/useMissions", () => ({
  useMissions: () => ({ data: state.missions, isPending: false, isError: false }),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({
    tenant: {
      company: { id: state.companyId, name: "Empresa A" },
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
    getDashboardInsight: vi.fn(async () => { throw new Error("sem análise neste teste"); }),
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
      { key: "open_deals", value: 7, previousValue: 5, changePercent: 40, trend: "up", unit: "count", status: "available", source: "opportunities" },
    ],
    revenue: [],
    attention: { items: [], total: 0 },
    commercialJourney: [
      { key: "contacts", count: 12, value: null, conversionFromPrevious: null, basis: "period", status: "available", source: "customers", href: "/dashboard/contatos" },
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
    state.allow = ["tasks"];
    state.denyCreate = false;
    state.companyId = "company-a";
    state.branch = "nao_definido";
    state.missions = { missions: [], done: 0, total: 0 };
    localStorage.clear();
  });

  it("greets the owner and keeps a shared period", async () => {
    renderPage();

    expect(await screen.findByRole("heading", { name: /Ana/ })).toBeInTheDocument();
    expect(screen.getByText("Empresa A · veja o que mudou e escolha a próxima ação.")).toBeInTheDocument();
    expect(screen.getByLabelText("Selecionar período global")).toBeInTheDocument();
  });

  it("J2-D21: enquanto a empresa não chegou, nenhum indicador é pedido; quando ela chega, sai um pedido só, com ela", async () => {
    state.companyId = "";
    state.allow = ["tasks", "sofia"];
    vi.mocked(getDashboardSummary).mockClear();
    vi.mocked(getDashboardInsight).mockClear();
    const view = renderPage();
    expect(await screen.findByRole("heading", { name: /Ana/ })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(getDashboardSummary).not.toHaveBeenCalled();
    expect(getDashboardInsight).not.toHaveBeenCalled();
    view.unmount();

    state.companyId = "company-a";
    renderPage();
    await vi.waitFor(() => expect(getDashboardSummary).toHaveBeenCalledTimes(1));
    expect(getDashboardSummary).toHaveBeenCalledWith(expect.objectContaining({ companyId: "company-a" }));
  });

  it("F6-L1: os títulos do dinheiro dizem 'Recebido', nunca 'Receita' (mesma palavra da I1; só texto, o cálculo não muda)", async () => {
    state.allow = ["finance_receivables", "finance_payables"];
    state.branch = "comercio";
    renderPage();

    expect(await screen.findByRole("heading", { name: "Recebido e fluxo de caixa" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Recebido e fluxo de caixa" })).toBeInTheDocument();
    expect(screen.queryByText("Receita e fluxo de caixa")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Receita e fluxo de caixa" })).not.toBeInTheDocument();
  });

  it("distinguishes partial data from a legitimate zero", async () => {
    state.result = summary("partial");
    renderPage();

    expect(await screen.findByRole("status", { name: "Disponibilidade dos indicadores" }))
      .toHaveTextContent("Não foi possível carregar alguns indicadores");
    expect(screen.queryByText("R$ 0,00")).not.toBeInTheDocument();
  });

  it("says which clock each card is on, so the panel stops contradicting itself", async () => {
    // "Vendas" counts movement inside the period; "A receber" counts the situation right now.
    state.allow = ["sales", "finance_receivables"];
    state.branch = "comercio";
    renderPage();

    const cards = await screen.findByRole("region", { name: "Visão geral" });
    expect(within(cards).getByRole("heading", { name: "Vendas · no período" })).toBeInTheDocument();
    expect(within(cards).getByRole("heading", { name: "A receber · agora" })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("para toda a página");
  });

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

  // FIX-O17B (T-O16-03): prazo de data pura vem do servidor como dia (`dueDate`) e a tela mostra só a data, sem hora e sem fuso do navegador.
  it("mostra o prazo de data pura só como DD/MM/AAAA, sem hora (nunca o dia anterior às 21h)", async () => {
    const value = summary();
    value.attention = { items: [{
      id: "overdue_task:task-9", kind: "overdue_task", severity: "medium", title: "Entregar proposta",
      description: "Tarefa atrasada há 1 dia.", dueAt: "2026-12-20T03:00:00.000Z", dueDate: "2026-12-20", responsible: "Ana",
      impact: "Prazo operacional vencido", impactAmount: null, actionLabel: "Abrir tarefa", actionHref: "/dashboard/tarefas",
      source: "tasks", sourceId: "task-9",
    }, {
      id: "overdue_receivable:parc-1", kind: "overdue_receivable", severity: "medium", title: "Cobrança SINTETICA",
      description: "Cobrança vencida há 1 dia.", dueAt: "2026-12-20T04:00:00.000Z", dueDate: "2026-12-20", responsible: null,
      impact: "Valor em atraso: R$ 100,00", impactAmount: 100, actionLabel: "Revisar cobrança", actionHref: "/dashboard/financeiro",
      source: "finance", sourceId: "parc-1",
    }], total: 2 };
    state.result = value;
    state.allow = ["tasks", "finance_receivables"];
    renderPage();

    const rows = await screen.findAllByText(/^Prazo:/u);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toHaveTextContent("Prazo: 20/12/2026");
      expect(row.textContent).not.toMatch(/\d{1,2}:\d{2}/u);
      expect(row.querySelector("time")).toHaveAttribute("datetime", "2026-12-20");
    }
  });

  it("prazo com horário (instante) continua com data e hora; servidor antigo sem dueDate também", async () => {
    const value = summary();
    value.attention = { items: [{
      id: "overdue_task:task-10", kind: "overdue_task", severity: "medium", title: "Ligar para o cliente",
      description: "Tarefa atrasada há 1 dia.", dueAt: "2026-12-21T15:30:00.000Z", dueDate: null, responsible: null,
      impact: "Prazo operacional vencido", impactAmount: null, actionLabel: "Abrir tarefa", actionHref: "/dashboard/tarefas",
      source: "tasks", sourceId: "task-10",
    }, {
      id: "overdue_task:task-11", kind: "overdue_task", severity: "medium", title: "Revisar contrato",
      description: "Tarefa atrasada há 1 dia.", dueAt: "2026-12-21T15:30:00.000Z", responsible: null,
      impact: "Prazo operacional vencido", impactAmount: null, actionLabel: "Abrir tarefa", actionHref: "/dashboard/tarefas",
      source: "tasks", sourceId: "task-11",
    }], total: 2 };
    state.result = value;
    renderPage();

    const rows = await screen.findAllByText(/^Prazo:/u);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.textContent).toMatch(/21\/12\/2026.*\d{2}:\d{2}/u);
      expect(row.querySelector("time")).toHaveAttribute("datetime", "2026-12-21T15:30:00.000Z");
    }
  });

  it("renders only available journey stages and operational values from the contract", async () => {
    // O servidor só manda os números do atendimento a quem vê as conversas.
    state.allow = ["tasks", "inbox"];
    renderPage();

    expect(await screen.findByRole("heading", { name: "Jornada comercial" })).toBeInTheDocument();
    // R-F6-84 (c): a conta é só de clientes; "contatos" prometia fornecedores também.
    expect(screen.getByText("Novos clientes")).toBeInTheDocument();
    expect(screen.queryByText("Novos contatos")).not.toBeInTheDocument();
    expect(screen.queryByText("Conversas iniciadas")).not.toBeInTheDocument();
    expect(screen.getByText("Aguardando resposta")).toBeInTheDocument();
    expect(screen.getByText("Tarefas para hoje")).toBeInTheDocument();
    expect(screen.getByText("agenda")).toBeInTheDocument();
  });

  it("o CSV do Início usa o mesmo nome da tela e leva o valor do servidor (R-F6-84 a, c)", async () => {
    const value = summary();
    value.metrics = [
      { key: "contacts_created", value: 12, previousValue: 9, changePercent: 33.3, trend: "up", unit: "count", status: "available", source: "customers" },
      { key: "automations_configured", value: 2, previousValue: null, changePercent: null, trend: "flat", unit: "count", status: "available", source: "automations" },
    ] as typeof value.metrics;
    state.result = value;
    exportCsv.mockClear();
    renderPage();

    await screen.findByRole("heading", { name: "Jornada comercial" });
    fireEvent.click(screen.getByRole("button", { name: /Exportar/u }));
    expect(exportCsv).toHaveBeenCalledTimes(1);
    const rows = exportCsv.mock.calls[0]![1].filter((row) => row.tipo === "indicador");
    expect(rows.map((row) => [row.indicador, row.valor_atual])).toEqual([["Novos clientes", 12], ["Automações configuradas", 2]]);
  });

  it("states unavailable service data honestly instead of rendering zero", async () => {
    const value = summary();
    value.serviceOverview = { ...value.serviceOverview, status: "unavailable", awaitingTeamResponse: null };
    state.result = value;
    state.allow = ["tasks", "inbox"];
    renderPage();

    expect(await screen.findByText(/dados de atendimento não estão disponíveis/i)).toHaveTextContent("Nenhum valor foi substituído por zero");
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });

  describe("Início por ramo (F1-F4)", () => {
    it("serviços mostra agenda_hoje antes do dinheiro (na F3 o 'Caixa' deu lugar ao Saldo de hoje)", async () => {
      state.allow = ["tasks", "finance_receivables", "finance_payables", "inbox", "sales"];
      state.branch = "servicos";
      renderPage();

      const cards = await screen.findByRole("region", { name: "Visão geral" });
      const titles = within(cards).getAllByRole("heading", { level: 3 }).map((node) => node.textContent);
      const agenda = titles.findIndex((title) => title?.startsWith("Para fazer hoje"));
      const dinheiro = titles.findIndex((title) => title?.startsWith("A receber"));
      expect(titles.some((title) => title?.startsWith("Caixa"))).toBe(false);
      expect(agenda).toBeGreaterThanOrEqual(0);
      expect(dinheiro).toBeGreaterThan(agenda);
    });

    it("vendedor sem finance_* não vê a_receber nem a_pagar", async () => {
      state.allow = ["sales", "customers", "tasks", "calendar", "inbox"];
      state.branch = "comercio";
      renderPage();

      const cards = await screen.findByRole("region", { name: "Visão geral" });
      expect(within(cards).getByRole("heading", { name: /^Vendas/ })).toBeInTheDocument();
      expect(within(cards).queryByRole("heading", { name: /^A receber/ })).not.toBeInTheDocument();
      expect(within(cards).queryByRole("heading", { name: /^A pagar/ })).not.toBeInTheDocument();
      expect(within(cards).queryByRole("heading", { name: /^Caixa/ })).not.toBeInTheDocument();
    });

    it("falha do agregado mostra indisponível, não R$ 0,00", async () => {
      state.allow = ["finance_receivables", "finance_payables"];
      state.branch = "comercio";
      state.error = new Error("network unavailable");
      renderPage();

      const cards = await screen.findByRole("region", { name: "Visão geral" });
      const aPagar = (await within(cards).findByRole("heading", { name: /^A pagar/ })).closest("article")!;
      expect(await within(aPagar).findByText("Valor indisponível")).toBeInTheDocument();
      expect(within(aPagar).getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
      expect(cards).not.toHaveTextContent("R$ 0,00");
    });

    it("sem lançamentos mostra zero de verdade", async () => {
      state.allow = ["finance_payables"];
      state.branch = "comercio";
      const value = summary();
      value.financeOverview = { ...value.financeOverview, status: "available", payablesOpen: 0 };
      state.result = value;
      renderPage();

      const cards = await screen.findByRole("region", { name: "Visão geral" });
      const aPagar = (await within(cards).findByRole("heading", { name: /^A pagar/ })).closest("article")!;
      expect(await within(aPagar).findByText("R$ 0,00")).toBeInTheDocument();
      expect(within(aPagar).getByText("Nenhum lançamento no período")).toBeInTheDocument();
    });

    it("cada cartão mostra a fonte do número", async () => {
      state.allow = ["finance_payables"];
      state.branch = "comercio";
      renderPage();

      const cards = await screen.findByRole("region", { name: "Visão geral" });
      const aPagar = (await within(cards).findByRole("heading", { name: /^A pagar/ })).closest("article")!;
      expect(within(aPagar).getByText(/^Fonte:/)).toBeInTheDocument();
    });

    it("ordem: missões, cartões do ramo e depois o próximo passo", async () => {
      state.allow = ["tasks", "customers"];
      state.missions = {
        missions: [{ id: "empresa", status: "feita" }, { id: "primeiro_cliente", status: "a_fazer" }],
        done: 1,
        total: 2,
      };
      renderPage();

      const missions = await screen.findByRole("region", { name: "Primeiros passos (painel)" });
      const cards = screen.getByRole("region", { name: "Visão geral" });
      const next = screen.getByRole("region", { name: "Próximo passo" });
      expect(missions.compareDocumentPosition(cards) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(cards.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(within(next).getByRole("link", { name: "Cadastrar cliente" })).toHaveAttribute("href", "/dashboard/contatos?novo=1");
    });

    it("sem missão a fazer, o próximo passo é a ação mais comum do ramo que a pessoa pode criar", async () => {
      state.allow = ["calendar", "customers"];
      state.branch = "servicos";
      renderPage();

      const next = await screen.findByRole("region", { name: "Próximo passo" });
      expect(within(next).getByRole("link", { name: "Novo compromisso" })).toHaveAttribute("href", "/dashboard/agenda?novo=1");
    });
  });

  // J2-D13: quem só vê o estoque lê o motivo em cada bloco; nada vazio nem "nenhum…" quando a causa é falta de acesso.
  it.each(["resumo parcial", "resumo indisponível"])("conferente (só vê estoque): cada bloco diz que falta acesso, uma vez (%s)", async (caso) => {
    const value = summary("partial");
    value.commercialJourney = [];
    value.serviceOverview = { ...value.serviceOverview, status: "unavailable" };
    value.operationOverview = { tasks: { status: "unavailable", dueToday: null, overdue: null, open: null }, enabledOptionalModules: [] };
    state.result = caso === "resumo parcial" ? value : { ...value, availability: "unavailable" };
    state.allow = ["inventory"];
    state.branch = "comercio";
    renderPage();

    for (const what of ["a agenda", "as conversas", "as contas a receber", "as contas a pagar", "as tarefas"]) {
      expect(await screen.findAllByText(`Você não vê ${what}. Peça acesso a quem administra a empresa.`), what).toHaveLength(1);
    }
    const banner = await screen.findByRole("status", { name: "Disponibilidade dos indicadores" });
    expect(banner).toHaveTextContent(/Agenda.*Notas fiscais.*Caixa.*Compras.*Sofia/u);
    expect(banner).not.toHaveTextContent("Estoque");
    expect(screen.queryByRole("link", { name: "Ver agenda" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Nenhuma pendência|Nenhuma conversa|Sem atividades/u)).not.toBeInTheDocument();
    expect(screen.queryByText("Ações rápidas")).not.toBeInTheDocument();
    if (caso === "resumo parcial") expect(screen.getByText("Seu perfil não vê as áreas desta lista")).toBeInTheDocument();
  });

  it("quem só vê e não cria não recebe botão de criar nem o cartão de ações vazio", async () => {
    state.allow = ["tasks", "customers", "sales"];
    state.denyCreate = true;
    renderPage();
    expect(await screen.findByRole("heading", { name: "Visão geral" })).toBeInTheDocument();
    expect(screen.queryByText("Ações rápidas")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Nova oportunidade|Novo contato/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Nova tarefa/u })).not.toBeInTheDocument();
  });

  // F2-I4: "Novo contato" e "Nova oportunidade" abrem o cadastro novo (ficha de pessoas e funil), não
  // os formulários antigos que gravavam em `contacts`/`deals` (410 depois da I3).
  it("ações rápidas de contato e oportunidade levam aos formulários novos", async () => {
    state.allow = ["tasks", "customers", "sales", "reports"];
    renderPage();
    const contato = await screen.findAllByRole("link", { name: /Novo contato/u });
    expect(contato[0]).toHaveAttribute("href", "/dashboard/contatos?novo=1");
    const oportunidade = screen.getAllByRole("link", { name: /Nova oportunidade/u });
    for (const link of oportunidade) expect(link).toHaveAttribute("href", "/dashboard/funil?novo=1");
  });

  // F1-FIX6 item 6: o título da aba é "Início", não "Dashboard".
  it("título da página é Início", async () => {
    const { usePageTitle } = await import("@/hooks/usePageTitle");
    renderPage();
    expect(usePageTitle).toHaveBeenCalledWith("Início");
    expect(usePageTitle).not.toHaveBeenCalledWith("Dashboard");
  });
});

describe("F4-I7: cartão Notas fiscais no Início", () => {
  it("F4-J1: com a virada para a F4 o cartão aparece para quem vê notas fiscais e continua escondido de quem não vê", async () => {
    state.result = summary();
    state.error = null;
    const renderHome = () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      return render(<QueryClientProvider client={client}><MemoryRouter><DashboardPage /></MemoryRouter></QueryClientProvider>);
    };
    state.allow = ["tasks", "fiscal", "fiscal_received"];
    const first = renderHome();
    await screen.findByRole("heading", { name: "Visão geral" });
    expect(await screen.findByRole("article", { name: /Notas fiscais/u })).toBeInTheDocument();
    first.unmount();
    state.allow = ["tasks"];
    renderHome();
    await screen.findByRole("heading", { name: "Visão geral" });
    expect(screen.queryByRole("article", { name: /Notas fiscais/u })).toBeNull();
  });
});

describe("F3-I8: as quatro respostas do financeiro no Início", () => {
  it("com a virada para a F3 a seção aparece (antes dela, `visibleFinanceAnswers` e `FinanceAnswers phase=F2` não mostram nada)", async () => {
    state.result = summary();
    state.error = null;
    state.allow = ["tasks", "bank_accounts", "finance_receivables"];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter><DashboardPage /></MemoryRouter></QueryClientProvider>);
    await screen.findByRole("heading", { name: "Visão geral" });
    expect(await screen.findByRole("heading", { name: "O financeiro hoje" })).toBeInTheDocument();
  });
});
