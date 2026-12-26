import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { Tenant } from "@/types/tenant";

import type { MetricDefinition, OperationalSummary, ReportLibraryItem, ReportResult } from "./api";

/**
 * F6-F1 — apoio dos testes da tela de Relatórios: provedores (QueryClient REAL, empresa e rotas) e as respostas do servidor
 * que os testes usam. Tudo `SINTETICO`, com os valores fechados à mão do plano da F6 (62000 = R$ 620,00; 5500 bp = +55,00 %;
 * diferença de conferência -100 = R$ -1,00). A tela só formata: estes números chegam prontos, como chegam do servidor.
 */
/** Empresa, área de trabalho e vínculo, como o app sempre entrega: o rascunho de "Salvar visão" (F2) grava por empresa e pessoa. */
const TENANT: TenantContextValue = { tenant: { company: { id: "empresa-1" }, workspace: { id: "ws-1" }, membership: { userId: "usuario-1" } } as Tenant, tenants: [], switchTenant: async () => undefined };

export function renderWithProviders(ui: ReactElement, options: { route?: string } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={TENANT}>
        <MemoryRouter initialEntries={[options.route ?? "/"]}>{ui}</MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

export const SINTETICO_METRIC: MetricDefinition = {
  key: "vendas_faturamento",
  label: "Faturamento SINTETICO",
  unit: "centavos",
  basis: "emissao",
  origin: { tables: ["sales_documents", "pos_sales"], columns: ["total_cents"] },
  formula: "Soma do total das vendas confirmadas e das vendas do caixa concluídas, sem as canceladas.",
  refresh: "tempo_real_na_consulta",
  limitations: ["Não inclui venda ainda não confirmada.", "Estimativa de comissão não entra."],
  revealedBy: [{ resource: "sales", action: "view" }],
  estimate: false,
  domain: "vendas",
};

export const SINTETICO_ESTIMATE_METRIC: MetricDefinition = {
  ...SINTETICO_METRIC,
  key: "indicador_estimado",
  label: "Saúde SINTETICO",
  unit: "contagem",
  basis: "composta",
  components: [{ metricKey: "vendas_faturamento", basis: "emissao" }, { metricKey: "cmv_total", basis: "movimento" }],
  estimate: true,
  limitations: ["Estimativa. Fator sem dado vale 50 (neutro)."],
};

export function sinteticoResult(overrides: Partial<ReportResult> = {}): ReportResult {
  return {
    reportKey: "vendas",
    title: "Vendas por canal",
    period: { from: "2026-12-01", to: "2026-12-21" },
    comparison: { mode: "nenhuma", period: null },
    columns: [
      { key: "rotulo", label: "Canal", kind: "texto" },
      { key: "vendas", label: "Vendas", kind: "inteiro" },
      { key: "faturamentoCents", label: "Faturamento", kind: "centavos", metricKey: "vendas_faturamento" },
      { key: "margemBp", label: "Margem", kind: "pontos_base" },
    ],
    rows: [
      { chave: "vendas", rotulo: "Vendas SINTETICO", vendas: 2, faturamentoCents: 42000, margemBp: 3000 },
      { chave: "pdv", rotulo: "Caixa SINTETICO", vendas: 1, faturamentoCents: 20000, margemBp: null },
    ],
    page: { page: 1, pageSize: 50, total: 2 },
    totals: { vendas: 3, faturamentoCents: 62000 },
    totalsComparison: null,
    reconciliation: [{ label: "Faturamento × vendas confirmadas", reportCents: 62000, sourceCents: 62000, differenceCents: 0, source: "sales_orders + pos_sales" }],
    metrics: ["vendas_faturamento"],
    metricBases: { vendas_faturamento: "emissao" },
    partial: false,
    restricted: [],
    limitations: ["Vendas do caixa e vendas confirmadas somadas por dia de emissão."],
    generatedAt: "2026-12-22T13:30:00.000Z",
    dataAsOf: "2026-12-22T13:29:58.000Z",
    timeZone: "America/Sao_Paulo",
    ...overrides,
  };
}

export const SINTETICO_COMPARISON = {
  faturamentoCents: { currentCents: 62000, previousCents: 40000, deltaCents: 22000, percentBp: 5500 },
  vendas: { currentCents: 3, previousCents: 0, deltaCents: 3, percentBp: null },
};

export const LIBRARY_FINANCEIRO: ReportLibraryItem[] = [
  { key: "dre_gerencial", title: "DRE gerencial", module: "finance" },
  { key: "fluxo_caixa", title: "Fluxo de caixa", module: "finance" },
  { key: "indicadores", title: "Indicadores", module: "finance" },
];

export const LIBRARY_COMPLETA: ReportLibraryItem[] = [
  ...LIBRARY_FINANCEIRO,
  { key: "vendas", title: "Vendas por canal", module: "crm" },
  { key: "compras", title: "Compras", module: "purchases" },
  { key: "estoque", title: "Posição de estoque", module: "inventory" },
  { key: "cmv", title: "CMV — custo das mercadorias vendidas", module: "inventory" },
  { key: "contratos", title: "Contratos recorrentes", module: "contracts" },
];

export function sinteticoSummary(overrides: Partial<OperationalSummary> = {}): OperationalSummary {
  return {
    period: { from: "2026-11-22", to: "2026-12-21" },
    allTime: false,
    timeZone: "America/Sao_Paulo",
    today: "2026-12-21",
    blocks: {
      clientes: { totalCount: 5, newCount: 2 },
      crm: { openCount: 2, wonCount: 2, lostCount: 1, conversionBp: 6667, openValueCents: 150000 },
      tarefas: { totalCount: 9, openCount: 2, doneCount: 7, overdueCount: 1, highPriorityCount: 4 },
      produtos: { totalCount: 6, activeCount: 2, productsCount: 3, servicesCount: 1 },
      conversas: { totalCount: 8, pendingCount: 2, overdueCount: 1, resolvedCount: 6 },
      financeiro: { receivedCents: 30000, openCents: 70000, overdueCents: 15000, periodTitlesCount: 1234 },
      caixa: { salesCents: 20000, salesCount: 2 },
    },
    restricted: [],
    partial: false,
    metrics: ["operacional_recebido"],
    metricBases: { operacional_recebido: "caixa" },
    limitations: ["Resumo da empresa ativa, calculado no servidor no momento da consulta, com o acesso de quem vê."],
    generatedAt: "2026-12-22T13:30:00.000Z",
    dataAsOf: "2026-12-22T13:29:58.000Z",
    ...overrides,
  };
}
