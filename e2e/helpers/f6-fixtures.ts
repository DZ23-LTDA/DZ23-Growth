import type { MetricDefinition, OperationalSummary, ReportColumn, ReportLibraryItem, ReportResult, ReportRow } from "../../src/features/reports/api";
import type { SavedView } from "../../src/features/reports/api-builder";
import type { ReportExportItem } from "../../src/features/reports/api-exports";
import type { ReportSchedule, ScheduleDelivery } from "../../src/features/reports/api-schedules";

/**
 * F6-J1: dados fictícios dos Relatórios na API simulada dos e2e (o "seed" das telas da F6): a biblioteca, um relatório aberto de cada
 * domínio, o resumo da Visão geral, uma visão salva, uma exportação pronta e outra vencida, um envio autorizado e outro aguardando.
 * Tudo é dado SINTETICO: os números chegam prontos, como chegam do servidor, com as colunas dos relatórios de verdade
 * (`backend/api/src/reports/library`) e os valores do plano da F6 (R$ 620,00 em vendas, R$ 400,00 em compras, R$ 33,00 de CMV).
 * `src/test/e2e-main-routes.test.ts` confere que cada resposta passa pela conferência de formato da própria tela.
 */
const PERIOD = { from: "2026-12-01", to: "2026-12-21" };
const GENERATED_AT = "2026-12-21T13:30:00.000Z";
const TIME_ZONE = "America/Sao_Paulo";
export const F6_SEED_EXPORT_ID = "66666666-0000-4000-8000-0000000000f6";
export const F6_SEED_SCHEDULE_ID = "77777777-0000-4000-8000-0000000000f6";

export const F6_LIBRARY: readonly ReportLibraryItem[] = [
  { key: "compras", title: "Compras", module: "purchases" },
  { key: "cmv", title: "CMV — custo das mercadorias vendidas", module: "inventory" },
  { key: "contratos", title: "Contratos recorrentes", module: "contracts" },
  { key: "dre_gerencial", title: "DRE gerencial", module: "finance" },
  { key: "fluxo_caixa", title: "Fluxo de caixa", module: "finance" },
  { key: "vendas", title: "Vendas por canal", module: "crm" },
  { key: "estoque", title: "Posição de estoque", module: "inventory" },
  { key: "movimentacoes_estoque", title: "Movimentações de estoque", module: "inventory" },
  { key: "indicadores", title: "Indicadores", module: "finance" },
  { key: "resumo_operacional", title: "Resumo da empresa", module: "reports" },
];

const texto = (key: string, label: string): ReportColumn => ({ key, label, kind: "texto" });
const centavos = (key: string, label: string): ReportColumn => ({ key, label, kind: "centavos" });

interface Seed { columns: ReportColumn[]; rows: ReportRow[]; totals: Record<string, number | null>; conferencia?: { label: string; cents: number; source: string } }

const RESULTS: Readonly<Record<string, Seed>> = {
  compras: {
    columns: [texto("rotulo", "Fornecedor, produto ou mês"), centavos("entradasCents", "Entradas de mercadoria"), centavos("devolvidoCents", "Devoluções de compra"), centavos("entradasLiquidasCents", "Entradas de mercadoria líquidas de devoluções")],
    rows: [{ chave: "f1", rotulo: "Distribuidora Joia de Abastecimento e Comércio de Alimentos SINTETICO", entradasCents: 50000, devolvidoCents: 10000, entradasLiquidasCents: 40000 }],
    totals: { entradasCents: 50000, devolvidoCents: 10000, entradasLiquidasCents: 40000 },
    conferencia: { label: "Entradas de mercadoria líquidas de devoluções × razão de estoque", cents: 40000, source: "Razão de estoque, no período" },
  },
  cmv: {
    columns: [texto("rotulo", "Produto, origem ou mês"), centavos("saidasCents", "CMV: saídas a custo por venda, PDV e OS"), centavos("estornosCents", "CMV: estornos e devoluções das saídas"), centavos("cmvCents", "CMV (custo das mercadorias vendidas)")],
    rows: [{ chave: "p1", rotulo: "Produto P1 SINTETICO", saidasCents: 4300, estornosCents: 1000, cmvCents: 3300 }],
    totals: { saidasCents: 4300, estornosCents: 1000, cmvCents: 3300 },
    conferencia: { label: "CMV × evento contábil do estoque", cents: 3300, source: "Eventos contábeis do estoque" },
  },
  contratos: {
    columns: [texto("rotulo", "Contrato, cliente ou periodicidade"), { key: "contratosAtivos", label: "Contratos ativos", kind: "inteiro" }, centavos("receitaRecorrenteMensalCents", "Receita recorrente mensal dos contratos")],
    rows: [{ chave: "c1", rotulo: "Manutenção mensal SINTETICO", contratosAtivos: 1, receitaRecorrenteMensalCents: 71333 }],
    totals: { contratosAtivos: 1, receitaRecorrenteMensalCents: 71333 },
  },
  dre_gerencial: {
    columns: [texto("rotulo", "Linha da DRE gerencial"), centavos("m_2026_11", "nov/2026"), centavos("totalCents", "Total do período"), { key: "percentualReceitaBp", label: "Sobre a receita bruta", kind: "pontos_base" }],
    rows: [
      { chave: "receita_bruta", rotulo: "Receita bruta", m_2026_11: 62000, totalCents: 62000, percentualReceitaBp: 10000 },
      { chave: "resultado", rotulo: "Resultado", m_2026_11: -1500, totalCents: -1500, percentualReceitaBp: -242 },
    ],
    totals: { totalCents: -1500 },
    conferencia: { label: "Resultado da DRE gerencial × razão financeiro", cents: -1500, source: "Razão financeiro" },
  },
  fluxo_caixa: {
    columns: [{ key: "periodo", label: "Dia", kind: "data" }, centavos("openingCents", "Saldo inicial"), centavos("realizedInCents", "Entradas realizadas"), centavos("realizedOutCents", "Saídas realizadas"), centavos("closingRealizedCents", "Saldo final realizado")],
    rows: [{ periodo: "2026-12-10", openingCents: 0, realizedInCents: 30000, realizedOutCents: 5000, closingRealizedCents: 25000 }],
    totals: { realizedInCents: 30000, realizedOutCents: 5000 },
    conferencia: { label: "Fluxo realizado (entradas − saídas) × razão de caixa", cents: 25000, source: "Razão de caixa" },
  },
  vendas: {
    columns: [texto("rotulo", "Canal, dia, mês, vendedor, cliente ou item"), { key: "vendas", label: "Quantidade de vendas", kind: "inteiro" }, centavos("faturamentoCents", "Faturamento")],
    rows: [{ chave: "vendas", rotulo: "Vendas", vendas: 2, faturamentoCents: 50000 }, { chave: "pdv", rotulo: "Caixa (PDV)", vendas: 1, faturamentoCents: 12000 }],
    totals: { vendas: 3, faturamentoCents: 62000 },
    conferencia: { label: "Faturamento consolidado × relatório de vendas", cents: 62000, source: "Relatório de vendas e relatório do caixa" },
  },
  estoque: {
    columns: [texto("deposito", "Depósito"), texto("produto", "Produto"), { key: "quantidadeMilli", label: "Quantidade em estoque", kind: "milesimos" }, centavos("valorCents", "Valor do estoque")],
    rows: [{ chave: "p1", deposito: "Depósito principal SINTETICO", produto: "Produto P1 SINTETICO", quantidadeMilli: 17000, valorCents: 18700 }],
    totals: { quantidadeMilli: 17000, valorCents: 18700 },
    conferencia: { label: "Valor do estoque × razão de estoque", cents: 18700, source: "Razão de estoque" },
  },
  indicadores: {
    columns: [texto("rotulo", "Indicador"), { key: "valorPontosBase", label: "Valor (%)", kind: "pontos_base" }, { key: "valorDias", label: "Valor (dias)", kind: "dias" }, texto("situacao", "Situação")],
    rows: [
      { chave: "margem", rotulo: "Margem bruta gerencial", valorPontosBase: 9468, valorDias: null, situacao: "Calculado" },
      { chave: "pmr", rotulo: "Prazo médio de recebimento (PMR)", valorPontosBase: null, valorDias: 31, situacao: "Calculado" },
    ],
    totals: {},
  },
  resumo_operacional: {
    columns: [texto("area", "Área"), texto("indicador", "Indicador"), centavos("valorCents", "Valor (R$)"), { key: "quantidade", label: "Quantidade", kind: "inteiro" }],
    rows: [
      { chave: "r1", area: "Financeiro", indicador: "Recebido no período", valorCents: 30000, quantidade: null },
      { chave: "r2", area: "Clientes", indicador: "Clientes novos no período", valorCents: null, quantidade: 2 },
    ],
    totals: {},
  },
};

/** Um relatório aberto de cada domínio da Biblioteca (`?aba=biblioteca&relatorio=<chave>`): viram rotas do aceite em `main-routes.ts`. */
export function f6ReportResult(key: string): ReportResult | undefined {
  const seed = RESULTS[key];
  const item = F6_LIBRARY.find((entry) => entry.key === key);
  if (!seed || !item) return undefined;
  return {
    reportKey: key, title: item.title, period: PERIOD, comparison: { mode: "nenhuma", period: null },
    columns: seed.columns, rows: seed.rows, page: { page: 1, pageSize: 50, total: seed.rows.length }, totals: seed.totals, totalsComparison: null,
    reconciliation: seed.conferencia ? [{ label: seed.conferencia.label, reportCents: seed.conferencia.cents, sourceCents: seed.conferencia.cents, differenceCents: 0, source: seed.conferencia.source }] : [],
    metrics: [], metricBases: {}, partial: false, restricted: [], limitations: ["Dado SINTETICO da API simulada do aceite."],
    generatedAt: GENERATED_AT, dataAsOf: GENERATED_AT, timeZone: TIME_ZONE,
  };
}

const SUMMARY: OperationalSummary = {
  period: { from: "2026-11-22", to: "2026-12-21" }, allTime: false, timeZone: TIME_ZONE, today: "2026-12-21",
  blocks: {
    clientes: { totalCount: 5, newCount: 2 },
    crm: { openCount: 2, wonCount: 2, lostCount: 1, conversionBp: 6667, openValueCents: 150000 },
    tarefas: { totalCount: 9, openCount: 2, doneCount: 7, overdueCount: 1, highPriorityCount: 4 },
    produtos: { totalCount: 6, activeCount: 2, productsCount: 3, servicesCount: 1 },
    conversas: { totalCount: 8, pendingCount: 2, overdueCount: 1, resolvedCount: 6 },
    financeiro: { receivedCents: 30000, openCents: 70000, overdueCents: 15000, periodTitlesCount: 4 },
    caixa: { salesCents: 12000, salesCount: 1 },
  },
  restricted: [], partial: false, metrics: [], metricBases: {}, limitations: ["Dado SINTETICO da API simulada do aceite."],
  generatedAt: GENERATED_AT, dataAsOf: GENERATED_AT,
};

const METRICS: readonly MetricDefinition[] = [];

const VIEW: SavedView = {
  id: "88888888-0000-4000-8000-0000000000f6", name: "Vendas do mês por canal SINTETICO", target: { kind: "biblioteca", reportKey: "vendas" },
  filters: { preset: "mes_atual", canal: "todos", agruparPor: "canal" }, comparison: "nenhuma", visibility: "privada", version: 1, ownerId: "dono-a", isMine: true,
  archivedAt: null, createdAt: GENERATED_AT, updatedAt: GENERATED_AT, capabilities: { open: true, edit: true, archive: true, share: true },
};

const exportItem = (id: string, status: "pronto" | "expirado"): ReportExportItem => ({
  id, sourceKind: "biblioteca", reportKey: "vendas", definitionId: null, definitionVersion: null, format: "xlsx", status, requestedBy: "dono-a",
  filters: { preset: "mes_atual" }, rowCount: 2, byteSize: 8200, errorCode: null, createdAt: GENERATED_AT, finishedAt: GENERATED_AT, expiresAt: "2026-12-28T13:30:00.000Z",
  capabilities: { download: status === "pronto" },
});
const EXPORTS: readonly ReportExportItem[] = [exportItem(F6_SEED_EXPORT_ID, "pronto"), exportItem("66666666-0000-4000-8000-0000000000e6", "expirado")];

const schedule = (id: string, name: string, authorized: boolean): ReportSchedule => ({
  id, name, ownerId: "dono-a", isMine: true, source: { kind: "biblioteca", reportKey: "vendas" }, filters: { preset: "mes_anterior", canal: "todos", agruparPor: "canal" },
  format: "xlsx", frequency: "semanal", weekday: 1, monthDay: null, localTime: "08:00", timeZone: TIME_ZONE, status: authorized ? "ativo" : "aguardando_autorizacao", version: 1,
  authorizedBy: authorized ? "dono-a" : null, authorizedAt: authorized ? GENERATED_AT : null, suspendedReason: null, suspendedMessage: null,
  nextOccurrenceAt: authorized ? "2026-12-28T11:00:00.000Z" : null, recipients: ["dono-a"], createdAt: GENERATED_AT, updatedAt: GENERATED_AT,
  capabilities: { edit: true, authorize: !authorized, pause: authorized, resume: false, close: true },
});
const SCHEDULES: readonly ReportSchedule[] = [
  schedule(F6_SEED_SCHEDULE_ID, "Vendas da semana SINTETICO", true),
  schedule("77777777-0000-4000-8000-0000000000e6", "Vendas para a contabilidade SINTETICO", false),
];
const DELIVERIES: readonly ScheduleDelivery[] = [{
  id: "99999999-0000-4000-8000-0000000000f6", scheduleVersion: 1, occurrenceKey: "2026-12-21T08:00", recipientUserId: "dono-a", status: "enviada", reason: null,
  exportId: F6_SEED_EXPORT_ID, provider: "simulador", createdAt: GENERATED_AT,
}];

/** Resposta de uma leitura dos Relatórios, ou `undefined` para o caminho que não é deles. Só GET. */
export function f6FixtureFor(pathname: string): unknown {
  if (!pathname.startsWith("/api/reports/")) return undefined;
  if (pathname === "/api/reports/library") return { items: F6_LIBRARY };
  if (pathname === "/api/reports/metrics") return { items: METRICS };
  if (pathname === "/api/reports/indicators/operational-summary") return { summary: SUMMARY };
  if (pathname === "/api/reports/definitions") return { items: [], capabilities: { create: true, saveView: true } };
  if (pathname === "/api/reports/views") return { items: [VIEW], capabilities: { create: true, saveView: true } };
  if (pathname === "/api/reports/exports") return { items: EXPORTS, capabilities: { seeAll: true }, timeZone: TIME_ZONE };
  if (pathname === "/api/reports/schedules") return { items: SCHEDULES, capabilities: { create: true } };
  if (/^\/api\/reports\/schedules\/[^/]+\/deliveries$/u.test(pathname)) return { items: DELIVERIES, page: 1, pageSize: 20, total: DELIVERIES.length };
  const report = /^\/api\/reports\/library\/([^/]+)$/u.exec(pathname);
  const result = report ? f6ReportResult(report[1]!) : undefined;
  return result ? { report: result } : undefined;
}
