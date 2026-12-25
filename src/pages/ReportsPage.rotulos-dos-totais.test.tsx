import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EffectiveAccess } from "../../backend/shared/src/access-control";
import { METRIC_CATALOG } from "../../backend/api/src/reports/catalog";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { ReportResult } from "@/features/reports/api";
import { LIBRARY_COMPLETA, sinteticoResult } from "@/features/reports/test-utils";
import { ACCESS_DONO, ACCESS_SOMENTE_LEITURA, ACCESS_VENDEDORA, DATASET_VENDAS_ITENS, builderResult, definitionView, savedView, serveApi, setServerProfile, type FakeCall, type FakeHandler } from "@/features/reports/test-utils-builder";
import { queryClient } from "@/lib/query-client";
import { apiError, apiMock, setViewport } from "@/test/parties";
import type { Tenant } from "@/types/tenant";

/**
 * J2-D20 — os cartões de total saíam com o nome interno ("operacional_conversas_total 124"), o dinheiro como inteiro de centavos
 * ("120.000" no lugar de R$ 1.200,00) e o selo "Estimativa" sumia em toda tela que não passava o catálogo de métricas ao corpo do
 * relatório. A página é a que a rota entrega; só a rede é falsa, no formato real (o catálogo é o do próprio servidor). Dados SINTETICOS.
 */
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
let profile: EffectiveAccess = ACCESS_DONO;
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...original, useAccess: () => ({ access: profile, status: "ready" as const, can: (resource: Parameters<typeof original.canAccess>[1], action?: Parameters<typeof original.canAccess>[2]) => original.canAccess(profile, resource, action) }) };
});

import { ReportsPage } from "./ReportsPage";

const TENANT = {
  tenant: { company: { id: "empresa-1" }, workspace: { id: "ws-1" }, membership: { userId: "usuario-1", role: "owner" } } as unknown as Tenant,
  tenants: [], switchTenant: async () => undefined,
} satisfies TenantContextValue;

const VIEW = savedView();
const DEF = definitionView();
const METRICS = "/api/reports/metrics";

/** Atendimentos, como `operational-lists.report.ts` devolve: os totais são indicadores do resumo, que não são coluna. */
const ATENDIMENTOS = sinteticoResult({
  reportKey: "atendimentos", title: "Atendimentos",
  columns: [{ key: "cliente", label: "Cliente", kind: "texto" }, { key: "situacao", label: "Status", kind: "texto" }],
  rows: [{ cliente: "Cliente SINTETICO", situacao: "Aberta" }],
  totals: { operacional_conversas_total: 124, operacional_conversas_pendentes: 7, operacional_conversas_atrasadas: 2, operacional_conversas_resolvidas: 110 },
  metrics: ["operacional_conversas_total", "operacional_conversas_pendentes", "operacional_conversas_atrasadas", "operacional_conversas_resolvidas"],
  metricBases: {}, reconciliation: [],
});

/** DRE, como `dre.report.ts` devolve: dinheiro numa chave sem o sufixo "Cents". */
const DRE = sinteticoResult({
  reportKey: "dre_gerencial", title: "DRE gerencial",
  columns: [{ key: "rotulo", label: "Linha", kind: "texto" }, { key: "totalCents", label: "Total", kind: "centavos" }],
  rows: [{ rotulo: "Despesas SINTETICO", totalCents: -45000 }],
  totals: { dre_receita_bruta: 120000, dre_resultado: 75000 },
  metrics: ["dre_receita_bruta", "dre_resultado"], metricBases: {}, reconciliation: [],
});

let calls: FakeCall[] = [];
const metricCalls = () => calls.filter((call) => call.path === METRICS);
function serve(report: ReportResult, extra: Record<string, FakeHandler> = {}) {
  calls = serveApi(apiMock(http), {
    "GET /api/reports/views": () => ({ items: [VIEW] }),
    "GET /api/reports/views/:id/run": () => ({ view: VIEW, report }),
    "GET /api/reports/library": () => ({ items: LIBRARY_COMPLETA }),
    "GET /api/reports/library/:key": () => ({ report }),
    "GET /api/reports/datasets": () => ({ items: [DATASET_VENDAS_ITENS] }),
    "GET /api/reports/definitions": () => ({ items: [DEF] }),
    "GET /api/reports/definitions/:id": () => ({ definition: DEF }),
    "GET /api/reports/definitions/:id/run": () => ({ definition: DEF, report }),
    "POST /api/reports/definitions/preview": () => ({ report }),
    "GET /api/reports/metrics": () => ({ items: METRIC_CATALOG }),
    ...extra,
  });
}

const page = (query: string) => render(
  <QueryClientProvider client={queryClient}>
    <TenantContext.Provider value={TENANT}>
      <MemoryRouter initialEntries={[`/dashboard/relatorios?${query}`]}><ReportsPage /></MemoryRouter>
    </TenantContext.Provider>
  </QueryClientProvider>,
);

/** Abre a visão salva pela página de Relatórios; desde o primeiro desenho nenhum total sai cru. */
async function openSavedView() {
  page("aba=visoes-salvas");
  await userEvent.setup().click(await screen.findByRole("button", { name: `Abrir ${VIEW.name}` }));
  await screen.findByTestId("relatorio-totais");
  expectNoRawTotal();
}

const card = (name: string) => screen.findByRole("group", { name });
/** Nenhum nome interno (com sublinhado) e nenhum dinheiro cru na área dos totais. */
const expectNoRawTotal = () => expect(screen.getByTestId("relatorio-totais").textContent).not.toMatch(/[a-z]_[a-z]|120\.000|75\.000/u);

function signInAs(access: EffectiveAccess) {
  profile = access;
  setServerProfile(access);
}

beforeEach(() => {
  queryClient.clear();
  Object.values(http).forEach((fn) => fn.mockReset());
  signInAs(ACCESS_DONO);
  setViewport(1280);
  window.localStorage.clear();
});

describe("Visões salvas — os totais com nome, dinheiro e selo certos (J2-D20)", () => {
  it("Atendimentos: os cartões saem com o rótulo em português, nunca com o nome interno", async () => {
    serve(ATENDIMENTOS);
    await openSavedView();
    expect(await card("Total de atendimentos")).toHaveTextContent("124");
    expect(await card("Atendimentos pendentes")).toHaveTextContent("7");
    expect(await card("Atendimentos com SLA estourado")).toHaveTextContent("2");
    expect(await card("Atendimentos resolvidos")).toHaveTextContent("110");
    expectNoRawTotal();
  });

  it("DRE: receita bruta de 120000 centavos sai como R$ 1.200,00, nunca 120.000; a diferença do comparativo também", async () => {
    serve({ ...DRE, totalsComparison: { dre_receita_bruta: { currentCents: 120000, previousCents: 100000, deltaCents: 20000, percentBp: 2000 } } });
    await openSavedView();
    expect(await card("Receita bruta da DRE gerencial")).toHaveTextContent(/R\$\s1\.200,00/u);
    expect(await card("Receita bruta da DRE gerencial")).toHaveTextContent(/\+R\$\s200,00/u);
    expect(await card("Resultado da DRE gerencial")).toHaveTextContent(/R\$\s750,00/u);
    expectNoRawTotal();
  });

  // Resposta sintética: nenhum relatório da biblioteca usa hoje a única métrica estimada do catálogo.
  it("métrica estimada: o selo 'Estimativa' aparece", async () => {
    serve(sinteticoResult({ totals: { saude_cliente_pontuacao: 72 }, metrics: ["saude_cliente_pontuacao"], metricBases: {} }));
    await openSavedView();
    expect(await screen.findByText("Estimativa")).toBeInTheDocument();
  });

  it("enquanto o catálogo não chega (rede lenta), o nome interno e o número cru já não aparecem", async () => {
    serve(DRE);
    const answer = http.get.getMockImplementation()!;
    http.get.mockImplementation((path: string, options?: unknown) => (path === METRICS ? new Promise(() => undefined) : answer(path, options)));
    await openSavedView();
    expect(await card("Receita bruta da DRE gerencial")).toHaveTextContent(/R\$\s1\.200,00/u);
    expectNoRawTotal();
  });

  it.each([[403, "ACCESS_ACTION_DENIED"], [500, "INTERNAL"]] as const)("o catálogo falha (%i): os totais continuam certos e nenhum erro aparece", async (status, code) => {
    serve(DRE, { "GET /api/reports/metrics": () => { throw apiError(status, code, "Catálogo recusado SINTETICO."); } });
    await openSavedView();
    await waitFor(() => expect(metricCalls()).toHaveLength(1));
    expect(await card("Receita bruta da DRE gerencial")).toHaveTextContent(/R\$\s1\.200,00/u);
    expectNoRawTotal();
    expect(screen.queryByText("Catálogo recusado SINTETICO.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("o rótulo que o servidor manda no catálogo vale mais que a reserva da tela", async () => {
    serve(ATENDIMENTOS, { "GET /api/reports/metrics": () => ({ items: METRIC_CATALOG.map((metric) => (metric.key === "operacional_conversas_total" ? { ...metric, label: "Conversas SINTETICO" } : metric)) }) });
    await openSavedView();
    expect(await card("Conversas SINTETICO")).toHaveTextContent("124");
  });

  it("somente leitura (relatórios: ver) lê o catálogo uma vez só", async () => {
    signInAs(ACCESS_SOMENTE_LEITURA);
    serve(ATENDIMENTOS);
    await openSavedView();
    expect(await card("Total de atendimentos")).toHaveTextContent("124");
    expect(metricCalls()).toHaveLength(1);
  });
});

describe("Visões salvas — perfil restrito (só relatórios: ver, e só os próprios registros)", () => {
  /** A vendedora, com o catálogo como o servidor o responde: relatórios: ver → todas as métricas. */
  it("nenhum pedido é recusado e o dinheiro sai como dinheiro", async () => {
    signInAs(ACCESS_VENDEDORA);
    serve(DRE);
    await openSavedView();
    await waitFor(() => expect(metricCalls()).toHaveLength(1));
    expect(await card("Receita bruta da DRE gerencial")).toHaveTextContent(/R\$\s1\.200,00/u);
    const answers = await Promise.allSettled(http.get.mock.results.map((entry) => entry.value as Promise<unknown>));
    expect(answers.filter((answer) => answer.status === "rejected")).toEqual([]);
  });

  it("a métrica do total não vem no catálogo do perfil: o rótulo e o dinheiro saem da reserva da tela", async () => {
    signInAs(ACCESS_VENDEDORA);
    serve(DRE, { "GET /api/reports/metrics": () => ({ items: METRIC_CATALOG.filter((metric) => !metric.key.startsWith("dre_")) }) });
    await openSavedView();
    await waitFor(() => expect(metricCalls()).toHaveLength(1));
    expect(await card("Receita bruta da DRE gerencial")).toHaveTextContent(/R\$\s1\.200,00/u);
    expectNoRawTotal();
  });
});
describe("Meus relatórios — construtor e editor com dinheiro sem o sufixo 'Cents'", () => {
  /** Formato real (`run-definition.ts`): cada total é uma medida, que também é coluna. */
  const REAL = builderResult();
  /** Sintético: total e selo só do catálogo, que o construtor não manda hoje. Prende o ponto comum nas duas telas. */
  const SYNTHETIC = builderResult({ totals: { faturamento_liquido: 62000, dre_resultado: 75000 }, metrics: ["vendas_itens_faturamento", "dre_resultado", "saude_cliente_pontuacao"] });

  async function openDefinition() {
    page("aba=meus-relatorios");
    await userEvent.setup().click(await screen.findByRole("button", { name: `Abrir ${DEF.name}` }));
    return within(await screen.findByRole("region", { name: DEF.name }));
  }
  async function openPreview() {
    page("aba=meus-relatorios");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Editar ${DEF.name}` }));
    await user.click(await screen.findByRole("button", { name: "Pré-visualizar" }));
    return within(await screen.findByRole("region", { name: "Prévia" }));
  }

  it.each([["construtor", openDefinition], ["prévia do editor", openPreview]] as const)("%s, formato real: a medida em dinheiro sai com nome e em reais", async (_name, open) => {
    serve(REAL);
    const area = await open();
    expect(await area.findByRole("group", { name: "Faturamento após descontos" })).toHaveTextContent(/R\$\s620,00/u);
    expectNoRawTotal();
  });

  it.each([["construtor", openDefinition], ["prévia do editor", openPreview]] as const)("%s, resposta sintética: total só do catálogo e selo 'Estimativa'", async (_name, open) => {
    serve(SYNTHETIC);
    const area = await open();
    expect(await area.findByRole("group", { name: "Resultado da DRE gerencial" })).toHaveTextContent(/R\$\s750,00/u);
    expect(area.getByText("Estimativa")).toBeInTheDocument();
    expectNoRawTotal();
  });
});
