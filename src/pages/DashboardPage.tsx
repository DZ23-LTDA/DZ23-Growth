import { lazy, Suspense, useMemo, useState } from "react";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant, hourIn, type InstantZone } from "@/lib/instante";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import {
  AlertCircle,
  ArrowRight,
  Download,
  LayoutGrid,
  Plus,
  RefreshCw,
} from "lucide-react";
import { toast } from "sonner";

import { EmptyState } from "@/components/common/EmptyState";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { IntegrationsHealth } from "@/components/dashboard/IntegrationsHealth";
import { SofiaExecutiveSummary } from "@/components/dashboard/SofiaExecutiveSummary";
import { buildAvailabilityNotice } from "@/services/dashboard-availability";
import { isDateOnly } from "@/lib/date-br";
import { greetingForHour } from "@/lib/greeting";
import { MODULES } from "@/stores/modulesStore";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/hooks/useAuth";
import { useAccess, type UseAccessResult } from "@/features/access/useAccess";
import type { AccessResource } from "../../backend/shared/src/access-control";
import { useBusinessDay } from "@/hooks/useBusinessDay";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useTenant } from "@/hooks/useTenant";
import { exportCsv } from "@/lib/csv";
import { ApiError } from "@/lib/http/ApiError";
import {
  dashboardQueryKey,
  getDashboardSummary,
  type DashboardAttentionItemDto,
  type DashboardFinanceOverviewDto,
  type DashboardJourneyStageDto,
  type DashboardOperationOverviewDto,
  type DashboardMetricKey,
  type DashboardPeriodKey,
  type DashboardResource,
  type DashboardServiceOverviewDto,
  getDashboardInsight,
  dashboardInsightQueryKey,
} from "@/services/dashboard.service";
import { useDashboardPrefsStore } from "@/stores/dashboardPrefsStore";
import { missionCatalogEntry, missionHref } from "@/app/modules/missions";
import { availableNewRecordTypes, newRecordHref } from "@/app/modules/shortcuts";
import { useBranchProfile } from "@/features/branch/useBranchProfile";
import { FinanceAnswers } from "@/features/home/FinanceAnswers";
import { FiscalNotesCard } from "@/features/home/FiscalNotesCard";
import { HomeCard } from "@/features/home/HomeCard";
import { homeCardState, visibleHomeCards } from "@/features/home/homeCards";
import { homeAreasNotSeen } from "@/features/home/homeAccess";
import { OperationsCards } from "@/features/home/OperationsCards";
import { MissionsPanel } from "@/features/missions/MissionsPanel";
import { useMissions } from "@/features/missions/useMissions";

const DashboardRevenueChart = lazy(() =>
  import("@/components/dashboard/DashboardRevenueChart").then((module) => ({ default: module.DashboardRevenueChart })),
);
const CustomizeDashboardDialog = lazy(() =>
  import("@/components/dashboard/CustomizeDashboardDialog").then((module) => ({ default: module.CustomizeDashboardDialog })),
);
const TaskFormDialog = lazy(() =>
  import("@/components/forms/TaskFormDialog").then((module) => ({ default: module.TaskFormDialog })),
);
// F2-I4: cliente e oportunidade nascem nos formulários novos (ficha de pessoas e funil), por link.
const NEW_CONTACT_HREF = newRecordHref("cliente");
const NEW_OPPORTUNITY_HREF = "/dashboard/funil?novo=1";

const PERIOD_LABELS: Record<DashboardPeriodKey, string> = {
  "30d": "Últimos 30 dias",
  "90d": "Últimos 90 dias",
  "180d": "Últimos 180 dias",
};

/** Nome de cada indicador no CSV exportado. */
const METRIC_LABEL: Record<DashboardMetricKey, string> = {
  revenue_received: "Recebido no período",
  receivables_open: "Contas a receber",
  open_deals: "Oportunidades abertas",
  contacts_created: "Novos clientes",
  tasks_open: "Tarefas abertas",
  automations_configured: "Automações configuradas",
};

/** Said on every card, so no reader has to guess which clock a number is on. */
const BASIS_LABEL = {
  period: "no período",
  current: "agora",
} as const;

export function DashboardPage() {
  usePageTitle("Início");
  const { tenant } = useTenant();
  const { user } = useAuth();
  const { can, status: accessStatus } = useAccess();
  const branchProfile = useBranchProfile();
  const missionsQuery = useMissions();
  const enabledWidgets = useDashboardPrefsStore((state) => state.enabled);
  const [period, setPeriod] = useState<DashboardPeriodKey>("30d");
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [taskOpen, setTaskOpen] = useState(false);
  // FUSO-TELAS (J1): "hoje / 7 / 30 dias" contam no fuso da EMPRESA, não no do computador. Sem o fuso lido, nada é pedido.
  const businessDay = useBusinessDay();
  const timezone = businessDay.timeZone;
  // J2-D21: ao recarregar, a empresa chega depois; sem ela o fuso é o padrão do produto e o pedido sairia sem empresa.
  const ready = timezone !== null && tenant.company.id !== "";
  const filters = useMemo(
    () => ({ companyId: tenant.company.id, period, timezone: timezone ?? "" }),
    [period, tenant.company.id, timezone],
  );
  // F1-C5: o que aparece aqui vem do acesso efetivo do servidor (sem `view`, o bloco não aparece).
  const canUseCrm = can("sales");
  const canUseContacts = can("customers");
  const canUseTasks = can("tasks");
  const canUseFinance = can("finance_receivables") || can("finance_payables");
  const canUseAutomations = can("settings");
  const canUseSofia = can("sofia");
  // J2-D13: "você não vê…" só com o acesso já respondido; enquanto carrega (ou se falhou) ninguém é chamado de sem acesso.
  const accessLoading = accessStatus === "loading";
  const cannotSee = (resource: AccessResource) => accessStatus === "ready" && !can(resource);
  const canCreateDeal = can("sales", "create");
  const canCreateTask = can("tasks", "create");
  const canCreateContact = can("customers", "create");
  const summaryQuery = useQuery({
    queryKey: dashboardQueryKey(tenant.company.id, filters),
    queryFn: () => getDashboardSummary(filters),
    enabled: ready,
    staleTime: 30_000,
  });
  // The insight is a second, slower call on purpose: the numbers must render
  // even when Sofia is unavailable.
  const insightQuery = useQuery({
    queryKey: dashboardInsightQueryKey(tenant.company.id, filters),
    queryFn: () => getDashboardInsight(filters),
    enabled: ready && canUseSofia && summaryQuery.data?.availability !== "unavailable",
    staleTime: 120_000,
    retry: false,
  });

  const availabilityNotice = useMemo(
    () => buildAvailabilityNotice(summaryQuery.data, accessStatus === "ready" ? homeAreasNotSeen(branchProfile.branch, (resource) => can(resource)) : []),
    [summaryQuery.data, accessStatus, branchProfile.branch, can],
  );
  const deniedResources = useMemo(
    () => new Set(availabilityNotice?.deniedResources ?? []),
    [availabilityNotice],
  );
  const hasWidget = (id: (typeof enabledWidgets)[number]) => enabledWidgets.includes(id);
  // F1-F4: cartões do ramo, só os que o acesso efetivo deixa ver e que o servidor não negou.
  const homeCards = useMemo(
    () => visibleHomeCards(branchProfile.homeCards, (resource) => can(resource), deniedResources),
    [branchProfile.homeCards, can, deniedResources],
  );
  const nextStep = useMemo(() => {
    // F1-FIX7 item 8: só missão que o app conhece (id desconhecido do servidor é ignorado).
    const mission = missionsQuery.data?.missions.find((item) => item.status === "a_fazer" && missionCatalogEntry(item.id) !== null);
    const entry = mission ? missionCatalogEntry(mission.id) : null;
    if (mission && entry) {
      return { title: entry.title, why: entry.why, label: entry.actionLabel, href: missionHref(mission.id) };
    }
    const common = availableNewRecordTypes(branchProfile.newRecordOrder, can)[0];
    return common
      ? { title: "Registre o que mais acontece no seu negócio", why: "Quanto mais o dia a dia estiver aqui, mais certos ficam os números do Início.", label: common.label, href: newRecordHref(common.id) }
      : null;
  }, [missionsQuery.data, branchProfile.newRecordOrder, can]);
  const dashboardDataAvailable = !summaryQuery.isError && summaryQuery.data?.availability !== "unavailable";

  const handleExport = () => {
    const summary = summaryQuery.data;
    if (!summary || summary.availability === "unavailable") {
      toast.error("Os dados do dashboard não estão disponíveis para exportação.");
      return;
    }
    const common = {
      empresa_id: tenant.company.id,
      empresa: tenant.company.name,
      disponibilidade: summary.availability,
      periodo_inicio: summary.period.from,
      periodo_fim: summary.period.to,
      fuso_horario: summary.period.timezone,
      consultado_em: summary.generatedAt,
    };
    try {
      exportCsv("dashboard-resumo", [
        ...summary.metrics.map((metric) => ({
          ...common,
          tipo: "indicador",
          indicador: METRIC_LABEL[metric.key],
          valor_atual: metric.value,
          valor_anterior: metric.previousValue ?? null,
          variacao_percentual: metric.changePercent ?? null,
          unidade: metric.unit,
          status: metric.status,
          origem: metric.source,
          atualizado_na_origem_em: metric.sourceUpdatedAt ?? null,
        })),
        ...summary.datasets.map((dataset) => ({
          ...common,
          tipo: "disponibilidade_da_fonte",
          origem: dataset.resource,
          status: dataset.status,
          motivo: dataset.reasonCode ?? "",
          registros_considerados: dataset.recordCount,
        })),
        ...summary.revenue.map((point) => ({
          ...common,
          tipo: "receita_e_despesas",
          mes: point.period,
          receita: point.revenue,
          despesas: point.expenses,
        })),
        ...summary.attention.items.map((item) => ({
          ...common,
          tipo: "atencao",
          alerta_id: item.id,
          severidade: item.severity,
          titulo: item.title,
          descricao: item.description,
          // Prazo de data pura sai como dia (AAAA-MM-DD), não como instante UTC; prazo com horário segue como instante.
          prazo: item.dueDate ?? item.dueAt,
          responsavel: item.responsible,
          impacto: item.impact,
          origem: item.source,
          registro_origem_id: item.sourceId,
          proxima_acao: item.actionLabel,
        })),
      ]);
      toast.success("Resumo do dashboard exportado com os filtros atuais.");
    } catch {
      toast.error("Não foi possível gerar o arquivo. Tente novamente.");
    }
  };

  const greeting = greetingForHour(hourIn(timezone));
  const firstName = user?.name.trim().split(/\s+/u)[0];

  return (
    <div className="space-y-6">
      <header className="rounded-xl border border-border bg-card p-5 shadow-sm sm:p-6">
        <div className="flex flex-col gap-5 xl:flex-row xl:items-start xl:justify-between">
          <div className="min-w-0">
            <p className="text-sm font-medium text-primary">Central de Comando Operacional</p>
            <h1 className="mt-1 break-words text-2xl font-semibold tracking-tight sm:text-3xl">
              {firstName ? `${greeting}, ${firstName}` : greeting}
            </h1>
            <p className="mt-2 break-words text-sm text-muted-foreground">
              {tenant.company.name} · veja o que mudou e escolha a próxima ação.
            </p>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end">
            <label className="grid gap-1 text-xs font-medium text-muted-foreground">
              Período global
              <Select value={period} onValueChange={(value) => setPeriod(value as DashboardPeriodKey)}>
                <SelectTrigger className="w-full sm:w-48" aria-label="Selecionar período global">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(PERIOD_LABELS).map(([key, label]) => (
                    <SelectItem key={key} value={key}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <Button variant="outline" onClick={() => setCustomizeOpen(true)}>
              <LayoutGrid className="h-4 w-4" /> Personalizar
            </Button>
            <Button variant="outline" onClick={handleExport} disabled={!summaryQuery.data}>
              <Download className="h-4 w-4" /> Exportar
            </Button>
            {canCreateDeal ? (
              <Button asChild><Link to={NEW_OPPORTUNITY_HREF}><Plus className="h-4 w-4" aria-hidden="true" /> Nova oportunidade</Link></Button>
            ) : canCreateTask ? (
              <Button onClick={() => setTaskOpen(true)}><Plus className="h-4 w-4" /> Nova tarefa</Button>
            ) : canCreateContact ? (
              <Button asChild><Link to={NEW_CONTACT_HREF}><Plus className="h-4 w-4" aria-hidden="true" /> Novo contato</Link></Button>
            ) : null}
          </div>
        </div>
        {timezone === null ? <BusinessDayNotice day={businessDay} className="mt-3" /> : null}
      </header>

      {summaryQuery.isError ? (
        <DashboardError onRetry={() => void summaryQuery.refetch()} />
      ) : null}

      {summaryQuery.data?.availability === "unavailable" ? <DashboardUnavailable /> : null}

      {availabilityNotice ? (
        <div role="status" aria-label="Disponibilidade dos indicadores" className="flex gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
          <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" />
          <div>
            <p className="text-sm font-medium">{availabilityNotice.title}</p>
            <p className="text-xs opacity-80">{availabilityNotice.detail}</p>
          </div>
        </div>
      ) : null}

      {/* F1-F4: missões (se houver) → cartões do ramo → próximo passo. F3-I8: as quatro respostas do financeiro vêm logo depois das missões (só a partir da F3 e só para quem vê). */}
      <MissionsPanel />
      <FinanceAnswers />

      {hasWidget("stats") ? (
        <section aria-labelledby="home-cards-title">
          <div className="mb-3 flex items-end justify-between gap-4">
            <div>
              <h2 id="home-cards-title" className="text-lg font-semibold">Visão geral</h2>
              <p className="text-sm text-muted-foreground">
                Cada cartão diz de onde vem o número e se conta {PERIOD_LABELS[period].toLowerCase()} ou a situação de agora.
              </p>
            </div>
            {summaryQuery.data ? (
              <p className="hidden text-xs text-muted-foreground sm:block">
                Consultado {formatDateTime(summaryQuery.data.generatedAt, timezone)}
              </p>
            ) : null}
          </div>
          {homeCards.length > 0 ? (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {homeCards.map((card) => (
                <HomeCard
                  key={card.id}
                  card={card}
                  state={homeCardState(card, summaryQuery)}
                  onRetry={() => void summaryQuery.refetch()}
                />
              ))}
            </div>
          ) : accessLoading ? <Skeleton className="h-32 w-full rounded-lg" /> : (
            <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
              {accessStatus === "error"
                ? "Não foi possível conferir o seu acesso agora. Recarregue a página para ver os cartões."
                : "Seu perfil não tem acesso às áreas destes cartões. Peça a um administrador da empresa para liberar."}
            </p>
          )}
          {/* F4-I7: o cartão das notas fiscais lê o servidor das notas, não o resumo; só a partir da F4 e para quem vê notas. */}
          <div className="mt-3 grid gap-3 empty:hidden sm:grid-cols-2 xl:grid-cols-3"><FiscalNotesCard /></div>
          {/* F5-H3: estoque, compras, caixa e ordens de serviço; só no ramo que usa cada tela, só para quem a vê e só a partir da F5. */}
          <div className="mt-3 empty:hidden"><OperationsCards branch={branchProfile.branch} /></div>
        </section>
      ) : null}

      {nextStep ? (
        <section aria-labelledby="next-step-title" className="rounded-xl border bg-card p-4 shadow-sm">
          <h2 id="next-step-title" className="text-base font-semibold">Próximo passo</h2>
          <p className="mt-1 text-sm font-medium">{nextStep.title}</p>
          <p className="text-sm text-muted-foreground">{nextStep.why}</p>
          <Button asChild size="sm" className="mt-3 min-h-11">
            <Link to={nextStep.href}>{nextStep.label}</Link>
          </Button>
        </section>
      ) : null}

      {dashboardDataAvailable ? <section aria-label="Prioridades e resumo da Sofia" className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(320px,0.75fr)]">
        <AttentionPanel
          items={(summaryQuery.data?.attention.items ?? []).filter((item) =>
            (item.source === "tasks" && canUseTasks)
              || (item.source === "finance" && canUseFinance)
              || (item.source === "automations" && canUseAutomations))}
          total={summaryQuery.data?.attention.total ?? 0}
          loading={summaryQuery.isLoading || accessLoading}
          partial={summaryQuery.data?.availability === "partial" || accessStatus === "error"}
          sight={sightOf([canUseTasks, canUseFinance, canUseAutomations], accessStatus)}
        />
        {canUseSofia ? (
          <SofiaExecutiveSummary
            insight={insightQuery.data}
            loading={insightQuery.isLoading}
            error={insightQuery.isError}
            limitMessage={insightQuery.error instanceof ApiError && insightQuery.error.code === "rate_limited" ? insightQuery.error.message : undefined}
            onRetry={() => void insightQuery.refetch()}
          />
        ) : null}
      </section> : null}

      {hasWidget("revenueChart") && dashboardDataAvailable && !(cannotSee("finance_receivables") && cannotSee("finance_payables")) ? (
        <section aria-label="Recebido e fluxo de caixa">
          <Suspense fallback={<Skeleton className="h-96 rounded-xl" />}>
            <DashboardRevenueChart data={summaryQuery.data?.revenue ?? []} loading={summaryQuery.isLoading} />
          </Suspense>
        </section>
      ) : null}

      {dashboardDataAvailable && summaryQuery.data ? (
        <CommercialJourney stages={summaryQuery.data.commercialJourney} sight={sightOf([canUseContacts, canUseCrm, can("inbox"), can("finance_receivables")], accessStatus)} />
      ) : null}

      {/* J2-D13: cada bloco diz o que a pessoa não vê, mesmo se o resumo não veio; com acesso e sem resumo, o bloco não aparece. */}
      <section aria-label="Financeiro, atendimento e operação" className="grid grid-cols-1 gap-4 empty:hidden xl:grid-cols-2">
        <FinanceOverview
          data={dashboardDataAvailable ? summaryQuery.data?.financeOverview : undefined}
          noReceivables={cannotSee("finance_receivables")}
          noPayables={cannotSee("finance_payables")}
        />
        <ServiceOverview data={dashboardDataAvailable ? summaryQuery.data?.serviceOverview : undefined} noAccess={cannotSee("inbox")} />
        <OperationOverview
          data={dashboardDataAvailable ? summaryQuery.data?.operationOverview : undefined}
          noTasks={cannotSee("tasks")}
          noCalendar={cannotSee("calendar")}
          seesCalendar={can("calendar")}
        />
      </section>

      {dashboardDataAvailable ? <IntegrationsHealth /> : null}

      {(hasWidget("quickActions") && (canCreateContact || canCreateTask || canCreateDeal)) || (hasWidget("activityFeed") && dashboardDataAvailable) ? <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {hasWidget("quickActions") && (canCreateContact || canCreateTask || canCreateDeal) ? <Card className="rounded-xl">
          <CardHeader><CardTitle className="text-base">Ações rápidas</CardTitle></CardHeader>
          <CardContent className="grid gap-2 sm:grid-cols-[repeat(auto-fit,minmax(11.5rem,1fr))]">
            {canCreateContact ? <Button variant="outline" asChild><Link to={NEW_CONTACT_HREF}><Plus className="h-4 w-4" aria-hidden="true" /> Novo contato</Link></Button> : null}
            {canCreateTask ? <Button variant="outline" onClick={() => setTaskOpen(true)}><Plus className="h-4 w-4" /> Nova tarefa</Button> : null}
            {canCreateDeal ? <Button variant="outline" asChild><Link to={NEW_OPPORTUNITY_HREF}><Plus className="h-4 w-4" aria-hidden="true" /> Nova oportunidade</Link></Button> : null}
          </CardContent>
        </Card> : null}
        {hasWidget("activityFeed") && dashboardDataAvailable ? <RecentActivity summary={summaryQuery.data} loading={summaryQuery.isLoading || accessLoading} sight={sightOf([canUseContacts, canUseCrm, can("inbox"), canUseFinance, canUseTasks, canUseAutomations], accessStatus)} /> : null}
      </section> : null}

      {enabledWidgets.length === 0 ? (
        <EmptyState
          title="Nenhum painel opcional ativo"
          description="Os controles principais continuam disponíveis. Use Personalizar para restaurar os indicadores e análises."
          action={<Button variant="outline" onClick={() => setCustomizeOpen(true)}><LayoutGrid className="h-4 w-4" /> Personalizar</Button>}
        />
      ) : null}

      {customizeOpen ? <Suspense fallback={null}><CustomizeDashboardDialog open onOpenChange={setCustomizeOpen} /></Suspense> : null}
      {taskOpen ? <Suspense fallback={null}><TaskFormDialog open onOpenChange={setTaskOpen} /></Suspense> : null}
    </div>
  );
}

/** Quanto das áreas de um bloco o perfil vê. Sem a resposta do acesso, nunca se diz "sem acesso". */
type Sight = "all" | "some" | "none";

function sightOf(seen: readonly boolean[], status: UseAccessResult["status"]): Sight {
  if (status !== "ready" || seen.every(Boolean)) return "all";
  return seen.some(Boolean) ? "some" : "none";
}

/** J2-D13: no lugar do dado que o perfil não vê. `what` começa com o artigo ("a agenda"). */
function NotSeen({ what }: { what: string }) {
  return <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">Você não vê {what}. Peça acesso a quem administra a empresa.</p>;
}

function attentionEmptyText(sight: Sight, partial: boolean): { title: string; description: string } {
  if (sight === "none") return { title: "Seu perfil não vê as áreas desta lista", description: "As pendências vêm de Tarefas, Financeiro e Automações. Peça acesso a quem administra a empresa." };
  if (sight === "some") return { title: "Nas áreas que o seu perfil vê, nada precisa de você agora", description: "As outras áreas ficam fora desta lista." };
  return {
    title: "Nenhuma pendência comprovada agora",
    description: partial ? "Nenhuma pendência foi encontrada nas fontes disponíveis; parte dos dados está indisponível." : "Não encontramos tarefas vencidas, cobranças atrasadas ou automações com falha.",
  };
}

function AttentionPanel({ items, total, loading, partial, sight }: { items: DashboardAttentionItemDto[]; total: number; loading: boolean; partial: boolean; sight: Sight }) {
  const visible = items.slice(0, 5);
  return (
    <Card className="rounded-xl" aria-labelledby="attention-title">
      <CardHeader>
        <h2 id="attention-title" className="text-base font-semibold leading-none tracking-tight">O que exige atenção</h2>
        <p aria-live="polite" className="text-sm text-muted-foreground">
          {total > 0 ? `${total} ${total === 1 ? "item exige" : "itens exigem"} ação, ordenados por gravidade e prazo.` : "Exceções comprovadas, ordenadas por gravidade e prazo."}
        </p>
      </CardHeader>
      <CardContent>
        {loading ? <Skeleton className="h-52 w-full rounded-lg" /> : items.length === 0 ? (
          <EmptyState {...attentionEmptyText(sight, partial)} />
        ) : (
          <>
            <ul className="space-y-3">
              {visible.map((item) => <AttentionRow key={item.id} item={item} />)}
            </ul>
            {items.length > visible.length ? <p className="mt-3 text-xs text-muted-foreground">Mostrando {visible.length} de {items.length} itens autorizados.</p> : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function AttentionRow({ item }: { item: DashboardAttentionItemDto }) {
  const companyZone = useCompanyZone();
  const severity = {
    critical: { label: "Crítica", className: "border-destructive/40 bg-destructive/5 text-destructive" },
    high: { label: "Alta", className: "border-amber-400/50 bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100" },
    medium: { label: "Média", className: "border-border bg-muted/40 text-foreground" },
  }[item.severity];
  return (
    <li className={`rounded-lg border p-4 ${severity.className}`}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full border border-current/30 px-2 py-0.5 text-xs font-semibold">{severity.label}</span>
            <p className="min-w-0 break-words text-sm font-semibold">{item.title}</p>
          </div>
          <p className="mt-2 break-words text-sm">{item.description}</p>
          <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs opacity-80">
            <div className="min-w-0 break-words"><dt className="sr-only">Impacto</dt><dd>{item.impact}</dd></div>
            {item.responsible ? <div className="min-w-0 break-words"><dt className="sr-only">Responsável</dt><dd>Responsável: {item.responsible}</dd></div> : null}
            {item.dueDate && isDateOnly(item.dueDate)
              // FIX-O17B (T-O16-03): prazo de data pura é um DIA da empresa; mostra DD/MM/AAAA sem hora e sem passar pelo fuso do navegador.
              ? <div><dt className="sr-only">Prazo</dt><dd>Prazo: <time dateTime={item.dueDate}>{formatDateOnly(item.dueDate)}</time></dd></div>
              : item.dueAt ? <div><dt className="sr-only">Prazo</dt><dd>Prazo: <time dateTime={item.dueAt}>{formatDateTime(item.dueAt, companyZone)}</time></dd></div> : null}
          </dl>
        </div>
        <Button asChild variant="outline" size="sm" className="min-h-11 shrink-0 bg-background text-foreground">
          <Link to={item.actionHref} aria-label={`${item.actionLabel}: ${item.title}`}>{item.actionLabel}<ArrowRight className="h-4 w-4" aria-hidden="true" /></Link>
        </Button>
      </div>
    </li>
  );
}

const NO_ACTIVITY: Record<Sight, { title: string; description: string }> = {
  all: { title: "Sem atividades no período", description: "Novas movimentações autorizadas aparecerão aqui." },
  some: { title: "Sem atividades no período nas áreas que o seu perfil vê", description: "As movimentações das outras áreas não aparecem aqui." },
  none: { title: "Seu perfil não vê as áreas destas atividades", description: "Peça acesso a quem administra a empresa." },
};

function RecentActivity({ summary, loading, sight }: { summary: Awaited<ReturnType<typeof getDashboardSummary>> | undefined; loading: boolean; sight: Sight }) {
  const companyZone = useCompanyZone();
  return (
    <Card className="rounded-xl">
      <CardHeader><CardTitle className="text-base">Atividades recentes</CardTitle></CardHeader>
      <CardContent>
        {loading ? <Skeleton className="h-36 w-full rounded-lg" /> : !summary?.recentActivity.items.length ? (
          <EmptyState {...NO_ACTIVITY[sight]} />
        ) : (
          <ul className="divide-y divide-border">
            {summary.recentActivity.items.map((item) => (
              <li key={`${item.resource}-${item.id}`} className="py-3 first:pt-0 last:pb-0">
                <p className="break-words text-sm font-medium">{item.title}</p>
                <p className="mt-1 text-xs text-muted-foreground">{resourceLabel(item.resource)} · {formatDateTime(item.occurredAt, companyZone)}</p>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

const JOURNEY_LABELS: Record<DashboardJourneyStageDto["key"], string> = {
  contacts: "Novos clientes",
  conversations: "Conversas iniciadas",
  opportunities: "Oportunidades",
  proposals: "Propostas",
  sales: "Vendas",
  receipts: "Recebimentos",
};

function CommercialJourney({ stages, sight }: { stages: DashboardJourneyStageDto[]; sight: Sight }) {
  const availableStages = stages.filter((stage) => stage.status === "available");
  return (
    <section aria-labelledby="commercial-journey-title">
      <div className="mb-3">
        <h2 id="commercial-journey-title" className="text-lg font-semibold">Jornada comercial</h2>
        <p className="text-sm text-muted-foreground">
          Cada etapa diz se conta o movimento do período ou o que está parado nela agora.
        </p>
      </div>
      {availableStages.length === 0 && sight === "none" ? (
        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">Seu perfil não vê as áreas desta jornada: clientes, conversas, vendas e recebimentos. Peça acesso a quem administra a empresa.</p>
      ) : availableStages.length === 0 ? (
        <UnavailableSection message="A jornada comercial não está disponível para este acesso ou período." />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          {availableStages.map((stage) => (
            <Link key={stage.key} to={stage.href} className="min-w-0 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <Card className="h-full rounded-xl transition hover:border-primary/50">
                <CardContent className="p-4">
                  <p className="break-words text-sm text-muted-foreground">
                    {JOURNEY_LABELS[stage.key]}
                    {/* Tolerante a um servidor mais antigo: sem o campo, o card
                        mostra só o nome, nunca um separador solto. */}
                    {BASIS_LABEL[stage.basis] ? (
                      <span> · {BASIS_LABEL[stage.basis]}</span>
                    ) : null}
                  </p>
                  <p className={stage.count == null ? "mt-2 text-base font-semibold" : "mt-2 break-words text-2xl font-semibold"}>{stage.count == null ? "Indisponível" : stage.count.toLocaleString("pt-BR")}</p>
                  {stage.value != null ? <p className="mt-1 break-words text-sm font-medium">{formatMoney(stage.value)}</p> : null}
                  <p className="mt-3 text-xs text-muted-foreground">
                    {/*
                      Was "Conversão não comprovável" — accurate and unreadable.
                      It appeared on five cards in a row and told an owner
                      nothing about what to do.
                    */}
                    {stage.conversionFromPrevious == null
                      ? "Ainda não dá para calcular a conversão: falta ligar estes registros aos da etapa anterior."
                      : `${stage.conversionFromPrevious.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}% da etapa anterior`}
                  </p>
                </CardContent>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}

function FinanceOverview({ data, noReceivables, noPayables }: { data: DashboardFinanceOverviewDto | undefined; noReceivables: boolean; noPayables: boolean }) {
  const none = noReceivables && noPayables;
  if (!data && !noReceivables && !noPayables) return null;
  return (
    <Card className="rounded-xl" aria-labelledby="finance-overview-title">
      <CardHeader>
        <h2 id="finance-overview-title" className="text-base font-semibold leading-none tracking-tight">Recebido e fluxo de caixa</h2>
        <p className="text-sm text-muted-foreground">Movimentações e obrigações confirmadas. Saldo líquido não representa lucro.</p>
      </CardHeader>
      <CardContent className="space-y-3">
        {noReceivables ? <NotSeen what="as contas a receber" /> : null}
        {noPayables ? <NotSeen what="as contas a pagar" /> : null}
        {!data || none ? null : data.status === "unavailable" ? <UnavailableSection message="Os dados financeiros não estão disponíveis para este acesso ou período." /> : (
          <dl className="grid gap-3 sm:grid-cols-2">
            {noReceivables ? null : (
              <>
                <OverviewValue label="Recebido" value={data.received} money />
                <OverviewValue label="A receber no período" value={data.receivableForecast} money />
                <OverviewValue label="A receber vencido" value={data.receivableOverdue} money />
              </>
            )}
            {noPayables ? null : (
              <>
                <OverviewValue label="Contas a pagar em aberto" value={data.payablesOpen} money />
                <OverviewValue label="Pagamentos feitos" value={data.expensesPaid} money />
              </>
            )}
            {noReceivables || noPayables ? null : (
              <>
                <OverviewValue label="Movimento líquido de caixa" value={data.netCashFlow} money />
                <OverviewValue label="Fluxo líquido projetado" value={data.projectedNetFlow} money />
              </>
            )}
          </dl>
        )}
      </CardContent>
    </Card>
  );
}

function ServiceOverview({ data, noAccess }: { data: DashboardServiceOverviewDto | undefined; noAccess: boolean }) {
  const companyZone = useCompanyZone();
  if (!data && !noAccess) return null;
  return (
    <Card className="rounded-xl" aria-labelledby="service-overview-title">
      <CardHeader>
        <h2 id="service-overview-title" className="text-base font-semibold leading-none tracking-tight">Atendimento</h2>
        <p className="text-sm text-muted-foreground">Fila operacional comprovada pelas conversas autorizadas.</p>
      </CardHeader>
      <CardContent>
        {!data || noAccess ? <NotSeen what="as conversas" /> : data.status === "unavailable" ? <UnavailableSection message="Os dados de atendimento não estão disponíveis para este acesso ou período." /> : (
          <div className="space-y-4">
            <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <OverviewValue label="Aguardando resposta" value={data.awaitingTeamResponse} />
              <OverviewValue label="Em atendimento" value={data.inProgress} />
              <OverviewValue label="Sem responsável" value={data.unassigned} />
              <OverviewValue label="Acima do SLA" value={data.aboveSla} />
              <OverviewValue label="Primeira resposta média" value={data.firstResponseAverageMinutes} suffix=" min" />
            </dl>
            {data.priorities.length > 0 ? (
              <div>
                <h3 className="text-sm font-semibold">Conversas prioritárias</h3>
                <ul className="mt-2 divide-y divide-border">
                  {data.priorities.slice(0, 5).map((item) => (
                    <li key={item.id} className="flex min-w-0 flex-col gap-1 py-3 first:pt-0 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <p className="break-words text-sm font-medium">{item.customer}</p>
                        <p className="break-words text-xs text-muted-foreground">{item.channel} · {serviceReasonLabel(item.reason)}{item.assignee ? ` · ${item.assignee}` : ""}</p>
                      </div>
                      {item.slaDueAt ? <time className="text-xs text-muted-foreground" dateTime={item.slaDueAt}>{formatDateTime(item.slaDueAt, companyZone)}</time> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : <p className="text-sm text-muted-foreground">Nenhuma conversa prioritária comprovada agora.</p>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function OperationOverview({ data, noTasks, noCalendar, seesCalendar }: { data: DashboardOperationOverviewDto | undefined; noTasks: boolean; noCalendar: boolean; seesCalendar: boolean }) {
  if (!data && !noTasks && !noCalendar) return null;
  return (
    <Card className="rounded-xl xl:col-span-2" aria-labelledby="operation-overview-title">
      <CardHeader>
        <h2 id="operation-overview-title" className="text-base font-semibold leading-none tracking-tight">Operação do dia</h2>
        <p className="text-sm text-muted-foreground">Compromissos atuais e módulos opcionais habilitados para a empresa.</p>
      </CardHeader>
      <CardContent className="space-y-4">
        {noTasks ? <NotSeen what="as tarefas" /> : !data ? null : data.tasks.status === "unavailable" ? <UnavailableSection message="As tarefas operacionais não estão disponíveis para este acesso." /> : (
          <dl className="grid gap-3 sm:grid-cols-3">
            <OverviewValue label="Tarefas para hoje" value={data.tasks.dueToday} />
            <OverviewValue label="Tarefas atrasadas" value={data.tasks.overdue} />
            <OverviewValue label="Tarefas abertas" value={data.tasks.open} />
          </dl>
        )}
        {noCalendar ? <NotSeen what="a agenda" /> : seesCalendar ? (
          <Button asChild variant="outline" size="sm" className="min-h-11">
            <Link to="/dashboard/agenda">Ver agenda</Link>
          </Button>
        ) : null}
        {data && data.enabledOptionalModules.length > 0 ? (
          <div>
            <h3 className="text-sm font-semibold">Módulos opcionais ativos</h3>
            <ul className="mt-2 flex flex-wrap gap-2">
              {/*
                The owner decides here which modules to keep, and the chips used
                to read "financial-docs", "knowledge-base" — the internal
                slugs. The module catalogue already has the commercial name
                for each; falling back to the slug only when a module is unknown
                keeps a newly added one visible instead of blank.
              */}
              {data.enabledOptionalModules.map((moduleId) => (
                <li key={moduleId} className="max-w-full break-words rounded-full border px-3 py-1 text-xs">
                  {MODULES.find((module) => module.id === moduleId)?.name ?? moduleId}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function OverviewValue({ label, value, money = false, suffix = "" }: { label: string; value: number | null; money?: boolean; suffix?: string }) {
  return (
    <div className="min-w-0 rounded-lg border bg-muted/20 p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-words text-lg font-semibold">{value == null ? "Indisponível" : money ? formatMoney(value) : `${value.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}${suffix}`}</dd>
    </div>
  );
}

function UnavailableSection({ message }: { message: string }) {
  return <p role="status" className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">{message} Nenhum valor foi substituído por zero.</p>;
}

function DashboardError({ onRetry }: { onRetry: () => void }) {
  return (
    <Card className="rounded-xl border-destructive/40" role="alert">
      <CardContent className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex gap-3">
          <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
          <div>
            <p className="text-sm font-medium">Não foi possível atualizar o dashboard</p>
            <p className="text-xs text-muted-foreground">Os números não serão substituídos por zeros. Tente novamente.</p>
          </div>
        </div>
        <Button variant="outline" size="sm" onClick={onRetry}><RefreshCw className="h-4 w-4" /> Tentar novamente</Button>
      </CardContent>
    </Card>
  );
}

function DashboardUnavailable() {
  return (
    <Card className="rounded-xl border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950" role="status">
      <CardContent className="flex gap-3 p-5 text-amber-950 dark:text-amber-100">
        <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" />
        <div>
          <p className="text-sm font-medium">Os indicadores não estão disponíveis para este acesso</p>
          <p className="text-xs opacity-80">Nenhum valor foi substituído por zero. Verifique suas permissões ou tente novamente mais tarde.</p>
        </div>
      </CardContent>
    </Card>
  );
}

function formatMoney(value: number): string {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** Dia puro (AAAA-MM-DD) como DD/MM/AAAA, sem `Date` e sem fuso: o dia da empresa nunca vira o dia anterior no navegador. */
function formatDateOnly(value: string): string {
  const match = DATE_ONLY.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : "data indisponível";
}

const formatDateTime = (value: string, zone: InstantZone): string => formatInstant(value, zone, "curto", "data indisponível");

function resourceLabel(resource: DashboardResource): string {
  return ({ customers: "Clientes", opportunities: "Funil", sales: "Vendas", finance: "Financeiro", tasks: "Tarefas", automations: "Automações", whatsapp: "Atendimento", modules: "Módulos" })[resource];
}

function serviceReasonLabel(reason: "sla_breached" | "awaiting_team" | "unassigned"): string {
  return ({ sla_breached: "SLA vencido", awaiting_team: "Aguardando equipe", unassigned: "Sem responsável" })[reason];
}

