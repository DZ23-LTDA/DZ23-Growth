import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { EmptyState } from "@/components/common/EmptyState";
import { Download, Printer, BarChart3 } from "lucide-react";
import type { InventoryMovement } from "@/stores/inventoryStore";
import { useInboxStore } from "@/stores/inboxStore";
import type { Sale } from "@/stores/posStore";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";
import { usePageTitle } from "@/hooks/usePageTitle";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { ScreenState } from "@/components/ds/ScreenState";
import { allListsEmpty, combineQueries } from "@/components/ds/combineQueries";
import { useAccess } from "@/features/access/useAccess";
import { SalesReportSection } from "@/features/sales-reports/SalesReportSection";
import { listCatalogItems, type CatalogItem } from "@/features/catalog/api";
import { catalogKeys } from "@/features/catalog/keys";
import { listOpportunities, listPipelines, type CrmOpportunity } from "@/features/crm/api";
import { crmKeys } from "@/features/crm/keys";
import { listParties } from "@/features/parties/api";
import { partiesKeys } from "@/features/parties/keys";
import { useTenant } from "@/hooks/useTenant";
import { useCompanyTimezone } from "@/features/finance-settings/hooks";
import { hojeLocal, hojeNoFuso, instanteDoPrazo, isDateOnly } from "@/lib/date-br";

/**
 * F2-I2: clientes, produtos e oportunidades vêm do domínio novo (`/api/parties`, `/api/catalog/items`,
 * `/api/crm/*`), nunca de `workspace_records` (contacts, products, deals).
 */
const CUSTOMERS_TOTAL_PARAMS = { role: "customer", page: 1, pageSize: 1 } as const;
const REPORT_CATALOG_PARAMS = { pageSize: 200 } as const;

type ReportOpportunity = CrmOpportunity & { stageName: string };

/** Todas as oportunidades dos funis da empresa, com o nome da etapa (o servidor aplica "só os seus"). */
async function listReportOpportunities(): Promise<ReportOpportunity[]> {
  const pipelines = await listPipelines();
  const stageNames = new Map(pipelines.flatMap((pipeline) => pipeline.stages.map((stage) => [stage.id, stage.name] as const)));
  const pages = await Promise.all(pipelines.map((pipeline) => listOpportunities({ pipelineId: pipeline.id })));
  return pages.flatMap((page) => page.items).map((item) => ({ ...item, stageName: stageNames.get(item.stageId) ?? "" }));
}

/** Lista de uma fonte para o "vazio": a página do servidor conta pelo total (a de clientes pede 1 item só). */
function asList(data: unknown): unknown {
  if (data && typeof data === "object" && !Array.isArray(data) && Array.isArray((data as { items?: unknown[] }).items)) {
    const page = data as { items: unknown[]; total?: number };
    return typeof page.total === "number" ? (page.total > 0 ? [page] : []) : page.items;
  }
  return data;
}

/** Sem nada para resumir: todas as listas vazias. */
function noReportData(data: unknown): boolean {
  if (!Array.isArray(data)) return false;
  return allListsEmpty(data.map(asList));
}
import { useFinance, useTasks } from "@/services/hooks";
import { useInventoryMovements } from "@/services/hooks/useInventory";
import { legacyMovementQuantity } from "@/features/inventory/format";
import { usePosSales } from "@/services/hooks/usePos";
import type { Invoice } from "@/features/finance/invoice-view";
import { centsToReais, summarizeInvoices } from "@/features/finance/invoice-summary";
import { InvoiceTruncatedNotice } from "@/features/finance/InvoiceTruncatedNotice";
import type { Task } from "@/types/sofia";

const fmt = (v: number) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(v);
const int = (v: number) => new Intl.NumberFormat("pt-BR").format(v);

type PeriodKey = "7d" | "30d" | "90d" | "365d" | "all";
const PERIODS: { key: PeriodKey; label: string; days: number | null }[] = [
  { key: "7d", label: "Últimos 7 dias", days: 7 },
  { key: "30d", label: "Últimos 30 dias", days: 30 },
  { key: "90d", label: "Últimos 90 dias", days: 90 },
  { key: "365d", label: "Último ano", days: 365 },
  { key: "all", label: "Todo o período", days: null },
];

function inPeriod(iso: string | undefined, days: number | null): boolean {
  if (!iso) return days === null;
  if (days === null) return true;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return false;
  return t >= Date.now() - days * 86_400_000;
}

/**
 * T-O18-03: fuso do "hoje" dos Relatórios. `timeZone` é o da empresa (Dados da empresa); sem ele (quem não tem
 * `settings.view` não lê o fuso, empresa sem fuso gravado ou leitura com erro) vale Brasília, o mesmo padrão do
 * servidor. `pending` = o fuso ainda carrega: não se conta tarefa de data pura nem se escolhe o dia de um instante.
 */
interface ReportClock { timeZone: string | null; pending: boolean }

/**
 * Tarefa atrasada (T-O17-06, T-O18-03), mesma regra da saúde do cliente: prazo de data pura (AAAA-MM-DD, dia que existe)
 * compara com o dia da empresa; prazo com horário compara pelo instante. Prazo vazio ou inválido nunca atrasa, e data
 * pura nunca atrasa enquanto o fuso da empresa carrega.
 */
function isTaskOverdue(dueAt: string | undefined, nowMs: number, clock: ReportClock): boolean {
  if (!dueAt) return false;
  if (isDateOnly(dueAt)) {
    if (clock.pending) return false;
    const now = new Date(nowMs);
    return dueAt < (clock.timeZone ? hojeNoFuso(clock.timeZone, now) : hojeLocal(now));
  }
  return instanteDoPrazo(dueAt) < nowMs;
}

/**
 * Dia do prazo para a tabela e o CSV: data pura sai como está; instante sai com o dia da empresa (nunca o dia UTC);
 * inválido (ou instante enquanto o fuso carrega) sai vazio.
 */
function taskDueDay(dueAt: string | undefined, clock: ReportClock): string {
  if (!dueAt) return "";
  if (isDateOnly(dueAt)) return dueAt;
  const ms = instanteDoPrazo(dueAt);
  if (!Number.isFinite(ms) || clock.pending) return "";
  const instant = new Date(ms);
  return clock.timeZone ? hojeNoFuso(clock.timeZone, instant) : hojeLocal(instant);
}

function exportCsv(filename: string, rows: Record<string, unknown>[]) {
  if (rows.length === 0) { toast.error("Sem dados para exportar"); return; }
  const headers = Object.keys(rows[0]);
  const csv = [
    headers.join(","),
    ...rows.map((r) => headers.map((h) => JSON.stringify(r[h] ?? "")).join(",")),
  ].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
  toast.success("CSV exportado");
}

interface Metric { label: string; value: string }

export function ReportRowsMobile({ rows }: { rows: Record<string, unknown>[] }) {
  return (
    <div className="space-y-3 md:hidden" data-testid="report-mobile-rows">
      {rows.slice(0, 8).map((row, index) => (
        <article key={index} className="rounded-lg border bg-card p-4">
          <dl className="space-y-2 text-sm">
            {Object.entries(row).map(([label, value]) => (
              <div key={label} className="flex items-start justify-between gap-4 border-b pb-2 last:border-0 last:pb-0">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="max-w-[65%] text-right font-medium break-words">{String(value ?? "—")}</dd>
              </div>
            ))}
          </dl>
        </article>
      ))}
    </div>
  );
}

function ReportCard({
  title,
  metrics,
  rows,
  csv,
  emptyHint,
}: {
  title: string;
  metrics: Metric[];
  rows: Record<string, unknown>[];
  csv: string;
  emptyHint: string;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
        <CardTitle className="text-base">{title}</CardTitle>
        <div className="flex gap-1">
          <Button size="sm" variant="ghost" onClick={() => exportCsv(csv, rows)}>
            <Download className="mr-1 h-3 w-3" />CSV
          </Button>
          <Button size="sm" variant="ghost" onClick={() => window.print()}>
            <Printer className="mr-1 h-3 w-3" />Imprimir
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <div className="mb-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {metrics.map((m) => (
            <div key={m.label} className="rounded-lg border bg-muted/30 p-3">
              <div className="text-xs text-muted-foreground">{m.label}</div>
              <div className="text-lg font-semibold">{m.value}</div>
            </div>
          ))}
        </div>
        {rows.length === 0 ? (
          <EmptyState title="Sem dados no período" description={emptyHint} />
        ) : (
          <>
          <div className="hidden overflow-x-auto md:block" data-testid="report-desktop-table">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  {Object.keys(rows[0]).map((k) => (
                    <th key={k} className="py-2 font-medium">{k}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 8).map((r, i) => (
                  <tr key={i} className="border-b last:border-0">
                    {Object.keys(rows[0]).map((k) => (
                      <td key={k} className="py-2">{String(r[k] ?? "—")}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ReportRowsMobile rows={rows} />
          {rows.length > 8 && (
            <p className="mt-2 text-xs text-muted-foreground">
              Mostrando 8 de {rows.length} registros. Use CSV para exportar tudo.
            </p>
          )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function ReportsPage() {
  usePageTitle("Relatórios");
  const [period, setPeriod] = useState<PeriodKey>("30d");
  const days = PERIODS.find((p) => p.key === period)?.days ?? null;
  const activeModules = useEffectiveModuleActiveMap();
  const isActive = (moduleId: string) => activeModules[moduleId] === true;
  const { can } = useAccess();
  // F1-FIX9: cada fonte só é pedida se o módulo está ligado E o perfil vê o recurso. O servidor
  // responde 403 para o resto; pedir mesmo assim derrubava a tela inteira para Financeiro/Contador.
  const canCustomers = isActive("contacts") && can("customers");
  const canProducts = (isActive("products") || isActive("inventory")) && can("products");
  const canTasks = isActive("tasks") && can("tasks");
  const canCrm = isActive("crm") && can("sales");
  const canFinance = isActive("finance") && (can("finance_receivables") || can("finance_payables"));
  const canInventory = isActive("inventory") && can("inventory");
  const canPos = isActive("pos") && can("pos");
  const canInbox = isActive("whatsapp") && can("inbox");
  // F1-FIX12: "sem permissão" só quando o perfil não vê nenhuma fonte dos relatórios. Módulo
  // desligado não é falta de permissão: com acesso e sem fonte ligada a tela mostra o vazio.
  const seesAnySource = (
    ["customers", "products", "tasks", "sales", "finance_receivables", "finance_payables", "inventory", "pos", "inbox"] as const
  ).some((resource) => can(resource));

  const { tenant } = useTenant();
  const companyId = tenant?.company?.id ?? "";
  // T-O18-03: fuso da empresa só é lido por quem tem `settings.view` (o mesmo guarda do hook em DunningPolicyEditor);
  // sem a permissão, com erro ou sem fuso gravado vale Brasília; enquanto carrega, data pura não atrasa.
  const companyTimezone = useCompanyTimezone(can("settings", "view"));
  const clockTimeZone = companyTimezone.data ?? null;
  const clockPending = companyTimezone.isLoading;
  const clock = useMemo<ReportClock>(() => ({ timeZone: clockTimeZone, pending: clockPending }), [clockTimeZone, clockPending]);
  const customersQuery = useQuery({
    queryKey: partiesKeys.list(companyId, CUSTOMERS_TOTAL_PARAMS),
    queryFn: () => listParties(CUSTOMERS_TOTAL_PARAMS),
    enabled: canCustomers,
  });
  const productsQuery = useQuery({
    queryKey: catalogKeys.items(companyId, REPORT_CATALOG_PARAMS),
    queryFn: () => listCatalogItems(REPORT_CATALOG_PARAMS),
    enabled: canProducts,
  });
  const tasksQuery = useTasks({ enabled: canTasks });
  const opportunitiesQuery = useQuery({
    queryKey: [...crmKeys.opportunityLists(companyId), "reports"],
    queryFn: listReportOpportunities,
    enabled: canCrm,
  });
  const financeQuery = useFinance({ enabled: canFinance });
  const customersTotal = customersQuery.data?.total ?? 0;
  const { data: tasksData = [] } = tasksQuery;
  const { data: invoicesData = [] } = financeQuery;
  const products: CatalogItem[] = useMemo(() => productsQuery.data?.items ?? [], [productsQuery.data]);
  const productsTotal = productsQuery.data?.total ?? products.length;
  const opportunities: ReportOpportunity[] = useMemo(() => opportunitiesQuery.data ?? [], [opportunitiesQuery.data]);
  const tasks = tasksData as Task[];
  const invoices = invoicesData as Invoice[];
  const invMovementsQuery = useInventoryMovements(undefined, { enabled: canInventory });
  const { data: invMovementsData = [] } = invMovementsQuery;
  const invMovements = invMovementsData as InventoryMovement[];
  const inboxThreads = useInboxStore((s) => s.threads);
  const threads = useMemo(() => (canInbox ? inboxThreads : []), [canInbox, inboxThreads]);
  const salesQuery = usePosSales({ enabled: canPos });
  const { data: salesData = [] } = salesQuery;
  // F1-B7: os relatórios juntam várias fontes; a tela espera todas, mostra erro (ou sem permissão)
  // se alguma falhar e explica quando ainda não há nenhum dado para resumir. F1-FIX9: só entram
  // as fontes que o perfil vê; estoque e conversas também contam para o vazio, com a mesma regra.
  // F1-FIX12: cada fonte entra com o MESMO `enabled` do hook; desligada não segura a tela.
  const reportQuery = combineQueries([
    { query: customersQuery, enabled: canCustomers },
    { query: productsQuery, enabled: canProducts },
    { query: tasksQuery, enabled: canTasks },
    { query: opportunitiesQuery, enabled: canCrm },
    { query: financeQuery, enabled: canFinance },
    { query: salesQuery, enabled: canPos },
    { query: invMovementsQuery, enabled: canInventory },
  ]);
  const isReportEmpty = (data: unknown) => noReportData(data) && threads.length === 0;
  const sales = salesData as Sale[];

  const consolidated = useMemo(() => {
    const now = Date.now();
    // F3-FIX12: pago pelo dia do pagamento (paidOn), só contas a receber na receita; somas em centavos inteiros.
    const finance = summarizeInvoices(invoices, { days });
    const invPeriod = finance.periodRows;
    // F2-I2: estado explícito da oportunidade (C7), não o nome da coluna.
    const pipeline = opportunities;
    const won = pipeline.filter((d) => d.status === "ganha");
    const lost = pipeline.filter((d) => d.status === "perdida");
    const conversion = pipeline.length > 0 ? (won.length / pipeline.length) * 100 : 0;
    const overdueTasks = tasks.filter((t) => t.status !== "Concluída" && isTaskOverdue(t.dueAt, now, clock));
    const pendingThreads = threads.filter((t) => t.status !== "Resolvida");
    const salesPeriod = sales.filter((s) => s.status === "concluida" && inPeriod(s.createdAt, days));
    const salesRevenue = salesPeriod.reduce((a, s) => a + s.total, 0);
    return {
      paidRevenue: centsToReais(finance.paidRevenueCents),
      openReceivable: centsToReais(finance.openReceivableCents),
      overdueValue: centsToReais(finance.overdueReceivableCents),
      pipelineValue: pipeline.reduce((a, d) => a + d.valueCents, 0) / 100,
      pipelineCount: pipeline.length,
      wonCount: won.length,
      lostCount: lost.length,
      conversion,
      overdueTasksCount: overdueTasks.length,
      pendingThreadsCount: pendingThreads.length,
      salesRevenue,
      salesCount: salesPeriod.length,
      invPeriod,
      pipeline,
      overdueTasks,
      pendingThreads,
      salesPeriod,
    };
  }, [invoices, opportunities, tasks, threads, sales, days, clock]);

  // F1-FIX9: indicadores só das fontes que o perfil vê; um "0" de fonte proibida enganaria.
  const kpis: Metric[] = [
    ...(canFinance
      ? [
          { label: "Receita (pago)", value: fmt(consolidated.paidRevenue) },
          { label: "A receber", value: fmt(consolidated.openReceivable) },
          { label: "Vencido", value: fmt(consolidated.overdueValue) },
        ]
      : []),
    ...(canCrm
      ? [
          { label: "Oportunidades", value: int(consolidated.pipelineCount) },
          { label: "Conversão", value: `${consolidated.conversion.toFixed(1)}%` },
        ]
      : []),
    ...(canProducts ? [{ label: "Produtos e serviços", value: int(productsTotal) }] : []),
    ...(canTasks ? [{ label: "Tarefas atrasadas", value: int(consolidated.overdueTasksCount) }] : []),
    ...(canInbox ? [{ label: "Atend. pendentes", value: int(consolidated.pendingThreadsCount) }] : []),
  ];

  const showFinance = canFinance;
  const showCrm = canCrm;
  const showTasks = canTasks;
  const showProducts = canProducts;
  const showInventory = canInventory;
  const showInbox = canInbox;
  const showPos = canPos;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Relatórios"
        description="Indicadores das vendas, do financeiro, do estoque e do atendimento da empresa."
        actions={
          <div className="flex items-center gap-2">
            <label htmlFor="relatorios-periodo" className="text-xs text-muted-foreground">Período</label>
            <Select value={period} onValueChange={(v) => setPeriod(v as PeriodKey)}>
              <SelectTrigger id="relatorios-periodo" className="h-9 w-[190px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                {PERIODS.map((p) => (
                  <SelectItem key={p.key} value={p.key}>{p.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        }
      />

      {!seesAnySource ? (
        // F1-FIX12: só vira "sem permissão" quando o perfil não vê nenhuma fonte por acesso.
        <ScreenState kind="forbidden" />
      ) : (
      <>
      {/* F2-G8: vendas confirmadas do servidor (F2-C8), com estados próprios; não depende das outras fontes. */}
      {canCrm ? <SalesReportSection /> : null}
      <ScreenBody
        query={reportQuery}
        loadingTitle="Carregando os relatórios…"
        isEmpty={isReportEmpty}
        empty={{
          title: "Ainda não há dados para os relatórios",
          description: "Os indicadores aparecem quando houver clientes, vendas ou lançamentos cadastrados.",
          action: { label: "Cadastrar um cliente", to: "/dashboard/contatos?novo=1" },
        }}
      >

      {showFinance && <InvoiceTruncatedNotice truncated={financeQuery.truncated} />}

      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <BarChart3 className="h-4 w-4" /> Visão consolidada
          </CardTitle>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => exportCsv("kpis-consolidados.csv", kpis.map((m) => ({ Indicador: m.label, Valor: m.value })))}
          >
            <Download className="mr-1 h-3 w-3" />CSV
          </Button>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-4">
            {kpis.map((m) => (
              <div key={m.label} className="rounded-lg border bg-muted/30 p-3">
                <div className="text-xs text-muted-foreground">{m.label}</div>
                <div className="text-lg font-semibold">{m.value}</div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        {showFinance && (
          <ReportCard
            title="Financeiro"
            csv="financeiro.csv"
            emptyHint="Nenhuma fatura no período. Lance uma conta em Financeiro."
            metrics={[
              { label: "Recebido", value: fmt(consolidated.paidRevenue) },
              { label: "Em aberto", value: fmt(consolidated.openReceivable) },
              { label: "Vencido", value: fmt(consolidated.overdueValue) },
              { label: "Faturas", value: int(consolidated.invPeriod.length) },
            ]}
            rows={consolidated.invPeriod.map((f) => ({
              Cliente: f.customer, Descrição: f.description, Valor: f.amount, Status: f.status, Vencimento: f.dueAt?.slice(0, 10) ?? "",
            }))}
          />
        )}

        {showCrm && (
          <ReportCard
            title="CRM"
            csv="crm.csv"
            emptyHint="Nenhuma oportunidade cadastrada. Adicione em /crm."
            metrics={[
              ...(canCustomers ? [{ label: "Clientes", value: int(customersTotal) }] : []),
              { label: "Oportunidades", value: int(consolidated.pipelineCount) },
              { label: "Ganhas", value: int(consolidated.wonCount) },
              { label: "Valor total", value: fmt(consolidated.pipelineValue) },
            ]}
            rows={consolidated.pipeline.map((p) => ({
              Oportunidade: p.title, Contato: p.contactName ?? "", Valor: p.valueCents / 100, Etapa: p.stageName,
            }))}
          />
        )}

        {showTasks && (
          <ReportCard
            title="Tarefas"
            csv="tarefas.csv"
            emptyHint="Nenhuma tarefa. Crie em Tarefas."
            metrics={[
              { label: "Total", value: int(tasks.length) },
              { label: "Concluídas", value: int(tasks.filter((t) => t.status === "Concluída").length) },
              { label: "Atrasadas", value: int(consolidated.overdueTasksCount) },
              { label: "Alta prioridade", value: int(tasks.filter((t) => t.priority === "Alta").length) },
            ]}
            rows={tasks.map((t) => ({
              Título: t.title, Responsável: t.owner, Prioridade: t.priority, Status: t.status, Prazo: taskDueDay(t.dueAt, clock),
            }))}
          />
        )}

        {showProducts && (
          <ReportCard
            title="Produtos e serviços"
            csv="produtos.csv"
            emptyHint="Sem produtos ou serviços no catálogo."
            metrics={[
              { label: "Itens", value: int(productsTotal) },
              { label: "Ativos", value: int(products.filter((p) => p.active).length) },
              { label: "Produtos", value: int(products.filter((p) => p.type === "produto").length) },
              { label: "Serviços", value: int(products.filter((p) => p.type === "servico").length) },
            ]}
            rows={products.map((p) => ({
              SKU: p.sku, Nome: p.name, Unidade: p.unit, Preço: p.salePriceCents / 100, Ativo: p.active ? "Sim" : "Não",
            }))}
          />
        )}

        {showInventory && (
          <ReportCard
            title="Movimentações de estoque"
            csv="estoque-movimentacoes.csv"
            emptyHint="Sem movimentações no período."
            metrics={[
              { label: "Entradas", value: int(invMovements.filter((m) => m.type === "entrada" && inPeriod(m.createdAt, days)).length) },
              { label: "Saídas", value: int(invMovements.filter((m) => m.type === "saida" && inPeriod(m.createdAt, days)).length) },
              { label: "Ajustes", value: int(invMovements.filter((m) => m.type === "ajuste" && inPeriod(m.createdAt, days)).length) },
              { label: "Total mov.", value: int(invMovements.filter((m) => inPeriod(m.createdAt, days)).length) },
            ]}
            rows={invMovements.filter((m) => inPeriod(m.createdAt, days)).map((m) => ({
              Produto: products.find((p) => p.id === m.productId)?.name ?? m.productId,
              // FIX-O13B (T-O12-03): linha em contagem cega diz "Oculto (contagem cega)" na tabela, nos cartões e no CSV.
              Tipo: m.type, Qtd: legacyMovementQuantity(m), Motivo: m.reason ?? "", Data: m.createdAt.slice(0, 10),
            }))}
          />
        )}

        {showPos && (
          <ReportCard
            title="PDV / Vendas"
            csv="pdv.csv"
            emptyHint="Nenhuma venda no período."
            metrics={[
              { label: "Vendas", value: int(consolidated.salesCount) },
              { label: "Receita", value: fmt(consolidated.salesRevenue) },
              { label: "Ticket médio", value: fmt(consolidated.salesCount > 0 ? consolidated.salesRevenue / consolidated.salesCount : 0) },
              { label: "Canceladas", value: int(sales.filter((s) => s.status === "cancelada" && inPeriod(s.createdAt, days)).length) },
            ]}
            rows={consolidated.salesPeriod.map((s) => ({
              Data: s.createdAt.slice(0, 10), Itens: s.items.length, Total: s.total, Vendedor: s.vendor ?? "",
            }))}
          />
        )}

        {showInbox && (
          <ReportCard
            title="Atendimentos (Inbox)"
            csv="atendimentos.csv"
            emptyHint="Sem atendimentos ativos."
            metrics={[
              { label: "Total", value: int(threads.length) },
              { label: "Pendentes", value: int(consolidated.pendingThreadsCount) },
              { label: "SLA estourado", value: int(threads.filter((t) => t.status !== "Resolvida" && new Date(t.slaDueAt).getTime() < Date.now()).length) },
              { label: "Resolvidas", value: int(threads.filter((t) => t.status === "Resolvida").length) },
            ]}
            rows={threads.map((t) => ({
              Cliente: t.customer, Canal: t.channel, Prioridade: t.priority, Status: t.status, Responsável: t.assignee ?? "—",
            }))}
          />
        )}

      </div>
      </ScreenBody>
      </>
      )}
    </div>
  );
}

export default ReportsPage;
