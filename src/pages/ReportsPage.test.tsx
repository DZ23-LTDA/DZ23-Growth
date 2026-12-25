import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessResource } from "../../backend/shared/src/access-control";
import { ApiError } from "@/lib/http/ApiError";
import { LIBRARY_COMPLETA, LIBRARY_FINANCEIRO, renderWithProviders, sinteticoResult, sinteticoSummary } from "@/features/reports/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

/**
 * F6-F1 — a página Relatórios virou o hub: resumo operacional do SERVIDOR (visão geral) e biblioteca de relatórios (aba).
 * QueryClient REAL do TanStack e os hooks reais; só a rede é trocada por funções falsas que respondem o que o servidor responde
 * (403 quando o perfil não vê nenhuma das fontes do resumo). Dados SINTETICOS.
 *
 * Lista de correspondência com o teste antigo (`ReportsPage.access.test.tsx`) e com `fix-o13b-relatorio-movimentos-contagem-cega.test.tsx`,
 * que esta suíte substitui (nenhuma asserção de comportamento perdida; só a origem do número mudou, do navegador para o servidor):
 *  - F3-FIX12 'Receita (pago)' soma só recebimentos pagos no período, pelo dia do pagamento → "Recebido" é `financeiro.receivedCents`
 *    do servidor (caixa); a regra mora nos testes da I1 (`report-operational-summary`, `f6-resumo-operacional.integration`). Aqui:
 *    "financeiro: Recebido, A receber em aberto e Vencido vêm do servidor" e "o rótulo 'Receita (pago)' não existe mais".
 *  - F3-FIX12 aviso de leitura truncada → o servidor soma no banco (sem teto de 200 linhas): "sem aviso de total incompleto".
 *  - Financeiro/Contador abrem pronto e não pedem o que não veem → "perfil financeiro: resumo só com o financeiro, biblioteca com DRE e
 *    Fluxo, e nenhuma leitura antiga é feita".
 *  - F2-I2 clientes/produtos/funil do domínio novo; serviços antigos nunca chamados → "nenhum hook ou leitura legada é chamado".
 *  - vendedor vê as seções dele e não pede o financeiro → "vendedor: blocos que o servidor mandou, sem financeiro".
 *  - F2-G8 seção Vendas do servidor (2 testes) → mantidos ("vendedor vê a seção Vendas…", "quem não vê vendas não recebe a seção").
 *  - T-O17-06 / T-O18-03 tarefa atrasada pelo dia da empresa (10 testes: data pura, fuso de Manaus, fuso carregando, data impossível,
 *    CSV com o dia da empresa) → mudaram para o servidor (I1: `isTaskOverdue`, fuso da empresa, 20/12 × 21/12, 2026-02-30 nunca
 *    atrasa); aqui "Tarefas atrasadas mostra o número do servidor, sem a tela comparar datas". O CSV da lista de tarefas saiu da
 *    página (a lista fica em Tarefas); exportar relatório é pela rota do servidor (`ReportViewer.test.tsx`, `api.test.ts`).
 *  - dono com estoque desligado: tela pronta sem pedir estoque → "módulo desligado: o bloco some".
 *  - sem nenhuma seção visível: a tela inteira ficava 'sem permissão' → agora só o bloco do resumo fica 'sem permissão' e a biblioteca
 *    segue útil (R-F6-16).
 *  - só o módulo Clientes ligado / nenhum módulo ligado: estado vazio, não 'sem permissão' → "sem nenhum bloco: estado vazio".
 *  - conversas contam para quem vê o atendimento e não contam para quem não vê → bloco `conversas` e `restricted` do servidor.
 *  - FIX-O13B contagem cega na tabela e nos cartões do celular → `ReportViewer.test.tsx` ("Movimentações de estoque (C7)": relatório `movimentacoes_estoque`,
 *    linha com `quantidade: null` e `contagemCega: true` mostra "Oculto (contagem cega)" na tabela e no cartão); o CSV agora é do servidor (C7).
 *    Nesta página: "nenhuma quantidade de estoque é lida ou mostrada".
 */
const legacy = vi.hoisted(() => ({ usePosSales: vi.fn(), useInventoryMovements: vi.fn(), summarizeInvoices: vi.fn(), useFinance: vi.fn(), useTasks: vi.fn(), listParties: vi.fn(), listCatalogItems: vi.fn(), listOpportunities: vi.fn(), exportCsv: vi.fn() }));
vi.mock("@/services/hooks/usePos", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/services/hooks/usePos")>()), usePosSales: legacy.usePosSales }));
vi.mock("@/services/hooks/useInventory", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/services/hooks/useInventory")>()), useInventoryMovements: legacy.useInventoryMovements }));
vi.mock("@/features/finance/invoice-summary", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/features/finance/invoice-summary")>()), summarizeInvoices: legacy.summarizeInvoices }));
vi.mock("@/services/hooks", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/services/hooks")>()), useFinance: legacy.useFinance, useTasks: legacy.useTasks }));
vi.mock("@/features/parties/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/features/parties/api")>()), listParties: legacy.listParties }));
vi.mock("@/features/catalog/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/features/catalog/api")>()), listCatalogItems: legacy.listCatalogItems }));

const reportsApi = vi.hoisted(() => ({ listReportLibrary: vi.fn(), getOperationalSummary: vi.fn(), runLibraryReport: vi.fn(), listMetricCatalog: vi.fn(), getMetricDefinition: vi.fn(), exportLibraryReport: vi.fn() }));
vi.mock("@/features/reports/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/features/reports/api")>()), ...reportsApi }));

// F2-G8: a seção "Vendas" lê o relatório do servidor (F2-C8); aqui só a rede é trocada.
const salesReport = {
  from: "2026-12-01", to: "2026-12-02", groupBy: "dia", kind: "venda",
  totals: { count: 2, grossCents: 30_000, discountCents: 0, netCents: 30_000, averageTicketCents: 15_000, receivableOpenCents: null, receivedCents: null },
  groups: [{ key: "2026-12-01", label: "01/12/2026", count: 2, netCents: 30_000 }],
  reconciliation: { salesNetCents: 30_000, receivablesCents: null, differenceCents: null },
  restricted: true, generatedAt: "2026-12-02T12:00:00.000Z", source: "vendas confirmadas + contas a receber vinculadas",
};
const getSalesReport = vi.hoisted(() => vi.fn());
vi.mock("@/features/sales-reports/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/features/sales-reports/api")>()), getSalesReport }));

// FUSO-TELAS: a seção "Vendas" sugere o período no dia da EMPRESA e lê o fuso dela; a empresa do teste está em Brasília (só o arranjo).
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: async () => ({ tenantId: "tenant-sintetico", companyId: "empresa-1", businessTimezone: "America/Sao_Paulo" }) } }));

let allowed: AccessResource[] = [];
let modules: Record<string, boolean> = {};
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => modules }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ allow: allowed }) };
});

import { ReportsPage } from "./ReportsPage";
import { REPORT_TABS } from "@/features/reports/tabs";

const FINANCEIRO: AccessResource[] = ["finance_receivables", "finance_payables", "bank_accounts", "customers", "purchases", "fiscal", "reports", "audit", "documents"];
const VENDEDOR: AccessResource[] = ["customers", "products", "sales", "inbox", "tasks", "calendar", "reports"];
const ALL_MODULES = { contacts: true, products: true, tasks: true, crm: true, finance: true, inventory: true, pos: true, whatsapp: true };

const page = (route = "/dashboard/relatorios") => renderWithProviders(<ReportsPage />, { route });
const legacyCalls = () => Object.values(legacy).reduce((sum, fn) => sum + fn.mock.calls.length, 0);

beforeEach(() => {
  for (const fn of [...Object.values(legacy), ...Object.values(reportsApi), getSalesReport]) fn.mockReset();
  allowed = FINANCEIRO;
  modules = ALL_MODULES;
  reportsApi.getOperationalSummary.mockResolvedValue(sinteticoSummary());
  reportsApi.listReportLibrary.mockResolvedValue(LIBRARY_FINANCEIRO);
  reportsApi.listMetricCatalog.mockResolvedValue([]);
  reportsApi.runLibraryReport.mockResolvedValue(sinteticoResult());
  getSalesReport.mockResolvedValue(salesReport);
  setViewport(1280);
});

describe("Relatórios — hub (F6-F1)", () => {
  it("a visão geral lê o resumo operacional do servidor e nenhum hook ou leitura legada é chamado", async () => {
    allowed = [...FINANCEIRO, "sales", "inbox", "tasks", "products", "pos", "inventory"];
    page();
    await screen.findByRole("group", { name: "Recebido no período" });
    expect(reportsApi.getOperationalSummary).toHaveBeenCalledWith(expect.objectContaining({ preset: "ultimos_30_dias" }));
    expect(legacyCalls()).toBe(0);
    expect(legacy.usePosSales).not.toHaveBeenCalled();
    expect(legacy.useInventoryMovements).not.toHaveBeenCalled();
    expect(legacy.summarizeInvoices).not.toHaveBeenCalled();
  });

  it("financeiro: Recebido no período, Contas a receber em aberto e Contas a receber vencidas vêm do servidor; 'Receita (pago)' não existe mais; sem aviso de total incompleto", async () => {
    page();
    await screen.findByRole("group", { name: "Recebido no período" });
    expect(screen.getByRole("group", { name: "Recebido no período" })).toHaveTextContent("R$ 300,00");
    expect(screen.getByRole("group", { name: "Contas a receber em aberto" })).toHaveTextContent("R$ 700,00");
    expect(screen.getByRole("group", { name: "Contas a receber vencidas" })).toHaveTextContent("R$ 150,00");
    expect(screen.queryByText("Receita (pago)")).toBeNull();
    expect(screen.queryByTestId("invoice-truncated-notice")).toBeNull();
  });

  it("'Tarefas atrasadas' mostra o número do servidor; a tela não compara datas nem lê o fuso", async () => {
    allowed = VENDEDOR;
    page();
    await screen.findByRole("group", { name: "Tarefas atrasadas" });
    expect(screen.getByRole("group", { name: "Tarefas atrasadas" })).toHaveTextContent("1");
    expect(legacy.useTasks).not.toHaveBeenCalled();
  });

  it("perfil financeiro: a biblioteca mostra DRE e Fluxo de caixa e não mostra Estoque", async () => {
    page("/dashboard/relatorios?aba=biblioteca");
    expect(await screen.findByText("DRE gerencial")).toBeInTheDocument();
    expect(screen.getByText("Fluxo de caixa")).toBeInTheDocument();
    expect(screen.queryByText("Posição de estoque")).toBeNull();
    expect(legacyCalls()).toBe(0);
  });

  it("vendedor: os blocos que o servidor mandou e a seção Vendas do servidor (F2-G8), sem financeiro", async () => {
    allowed = VENDEDOR;
    reportsApi.getOperationalSummary.mockResolvedValue(sinteticoSummary({ blocks: { ...sinteticoSummary().blocks, financeiro: null }, restricted: ["financeiro"] }));
    page();
    const section = await screen.findByRole("region", { name: "Vendas" });
    expect(await within(section).findByRole("group", { name: "Valor líquido" })).toHaveTextContent("R$ 300,00");
    expect(within(section).getByRole("group", { name: "A receber em aberto" })).toHaveTextContent("Restrito ao seu perfil");
    expect(getSalesReport).toHaveBeenCalled();
    expect(await screen.findByRole("region", { name: "Financeiro" })).toHaveTextContent("Restrito ao seu perfil");
  });

  it("F2-G8: quem não vê vendas (ou está sem o módulo CRM) não recebe a seção Vendas nem pede o relatório", async () => {
    allowed = FINANCEIRO;
    page();
    await screen.findByRole("group", { name: "Recebido no período" });
    expect(screen.queryByRole("region", { name: "Vendas" })).toBeNull();
    expect(getSalesReport).not.toHaveBeenCalled();
  });

  it("R-F6-16: sem nenhuma das sete fontes (403 do resumo) o bloco mostra 'sem permissão' e a página segue útil pela biblioteca", async () => {
    allowed = ["reports"];
    reportsApi.getOperationalSummary.mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "Sem permissão" }));
    page();
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Relatórios" })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("tab", { name: "Biblioteca" }));
    expect(await screen.findByText("DRE gerencial")).toBeInTheDocument();
  });

  it("sem nenhum bloco (módulos desligados): estado vazio e não 'sem permissão'", async () => {
    modules = {};
    reportsApi.getOperationalSummary.mockResolvedValue(sinteticoSummary({ blocks: {}, metrics: [] }));
    page();
    expect(await screen.findByText("Ainda não há dados para os relatórios")).toBeInTheDocument();
    expect(screen.queryByText("Sem permissão para ver esta tela")).toBeNull();
  });

  it("módulo de estoque: nenhuma quantidade (nem de contagem cega) é lida ou mostrada nesta página", async () => {
    allowed = [...FINANCEIRO, "inventory"];
    page();
    await screen.findByRole("group", { name: "Recebido no período" });
    expect(screen.queryByText("Movimentações de estoque")).toBeNull();
    expect(screen.queryByText(/Oculto \(contagem cega\)/u)).toBeNull();
    expect(legacy.useInventoryMovements).not.toHaveBeenCalled();
  });

  it("exportar não monta CSV no navegador: nenhum arquivo é criado ao abrir a página", async () => {
    const createObjectURL = vi.fn(() => "blob:x");
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    page();
    await screen.findByRole("group", { name: "Recebido no período" });
    expect(screen.queryByRole("button", { name: /^CSV$/u })).toBeNull();
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it("as abas vêm de tabs.ts (arquivo de junção): Visão geral, Biblioteca, Meus relatórios, Visões salvas, Exportações e Envios agendados; a aba da URL vale; aba desconhecida cai na primeira", async () => {
    expect(REPORT_TABS.map((tab) => tab.id)).toEqual(["visao-geral", "biblioteca", "meus-relatorios", "visoes-salvas", "exportacoes", "envios"]);
    page("/dashboard/relatorios?aba=biblioteca");
    expect(await screen.findByRole("tab", { name: "Biblioteca", selected: true })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Recebido no período" })).toBeNull();
  });

  it("aba desconhecida na URL abre a visão geral", async () => {
    page("/dashboard/relatorios?aba=que-nao-existe");
    expect(await screen.findByRole("tab", { name: "Visão geral", selected: true })).toBeInTheDocument();
    expect(await screen.findByRole("group", { name: "Recebido no período" })).toBeInTheDocument();
  });

  it("abrir um relatório da biblioteca mostra o visualizador e voltar traz a biblioteca de novo; o relatório fica na URL", async () => {
    reportsApi.listReportLibrary.mockResolvedValue(LIBRARY_COMPLETA);
    page("/dashboard/relatorios?aba=biblioteca");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Abrir Vendas por canal/u }));
    expect(await screen.findByRole("group", { name: "Faturamento" })).toHaveTextContent("R$ 620,00");
    expect(reportsApi.runLibraryReport).toHaveBeenCalledWith("vendas", expect.anything());
    await user.click(screen.getByRole("button", { name: "Voltar à biblioteca" }));
    expect(await screen.findByText("Posição de estoque")).toBeInTheDocument();
  });

  it("abre direto no relatório pelo endereço (?relatorio=)", async () => {
    page("/dashboard/relatorios?aba=biblioteca&relatorio=vendas");
    expect(await screen.findByRole("group", { name: "Faturamento" })).toBeInTheDocument();
  });

  it("acessível e em 390 px, sem rolagem lateral", async () => {
    setViewport(390);
    allowed = [...FINANCEIRO, "sales"];
    const { container } = page();
    await screen.findByRole("group", { name: "Recebido no período" });
    await waitFor(() => expect(getSalesReport).toHaveBeenCalled());
    await screen.findByRole("group", { name: "Valor líquido" });
    // A lista de abas (quebra linha) e as tabelas da seção Vendas (rolagem própria, da F2-G8) ficam de fora: a página em si não rola de lado.
    expect(Array.from(container.querySelectorAll(".overflow-x-auto")).filter((element) => element.getAttribute("role") !== "tablist" && element.querySelector(":scope > table") === null)).toEqual([]);
    await expectNoAxeViolations(container);
  });
});
