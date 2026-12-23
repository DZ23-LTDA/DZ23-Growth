import { useMemo, type ReactNode } from "react";
import { hourIn } from "@/lib/instante";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import {
  ArrowRight,
  CalendarDays,
  Check,
  CircleDollarSign,
  FileText,
  ListChecks,
  Lock,
  MessageCircle,
  Plug,
  Sparkles,
  ShieldCheck,
} from "lucide-react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/hooks/useAuth";
import { useBusinessDay } from "@/hooks/useBusinessDay";
import { useDocuments, useFinance, useTasks, useWhatsapp } from "@/services/hooks";
import { RESTRICTED } from "@/features/access/restricted-text";
import { useAccess } from "@/features/access/useAccess";
import { addDays, startOfDayIso, timeBr } from "@/features/appointments/api";
import { useAppointments } from "@/features/appointments/hooks";
import { centsToReais, summarizeInvoices } from "@/features/finance/invoice-summary";
import { InvoiceTruncatedNotice } from "@/features/finance/InvoiceTruncatedNotice";
import { useIntegrationConnections } from "@/services/integration-connections.service";
import { cn } from "@/lib/utils";
import { agentExecutionService } from "@/services/agent-execution.service";
import { greetingForHour } from "@/lib/greeting";

type RecordLike = Record<string, unknown> & { id: string };

const providerLabels: Record<string, string> = {
  meta_whatsapp: "WhatsApp",
  focus_nfe: "Emissão de notas",
  resend: "E-mail",
  smtp: "E-mail",
};

function records(value: unknown): RecordLike[] {
  return Array.isArray(value)
    ? value.filter((item): item is RecordLike =>
        Boolean(
          item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string",
        ),
      )
    : [];
}

function text(item: RecordLike, ...keys: string[]): string {
  for (const key of keys) {
    const value = item[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function number(item: RecordLike, ...keys: string[]): number {
  for (const key of keys) {
    const value = item[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 0;
}

function normalizedStatus(item: RecordLike): string {
  return text(item, "status").toLocaleLowerCase("pt-BR");
}

function money(value: number): string {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

export function OperationalOverview() {
  const companyZone = useCompanyZone();
  const { user } = useAuth();
  // F5-L1 (G-28): os compromissos de hoje vêm da agenda nova (/api/appointments, dia da empresa), com o gate calendar.view.
  const { can, status: accessStatus } = useAccess();
  const canCalendar = can("calendar", "view");
  // FIX-J2: cada área do Início só é pedida a quem a vê; para os outros a tela diz que é restrita, em vez de "nenhum" ou zero.
  const canTasks = can("tasks");
  const canInbox = can("inbox");
  const canReceivables = can("finance_receivables");
  const canDocuments = can("documents");
  const canSofia = can("sofia");
  const accessLoading = accessStatus === "loading";
  const seesEverything = canTasks && canInbox && canReceivables && canDocuments && canSofia;
  const tasksQuery = useTasks({ enabled: canTasks });
  const conversationsQuery = useWhatsapp({ enabled: canInbox });
  const businessDay = useBusinessDay();
  const agendaToday = businessDay.today || "1970-01-01";
  const calendarQuery = useAppointments({ from: startOfDayIso(agendaToday, companyZone), to: startOfDayIso(addDays(agendaToday, 1), companyZone) }, canCalendar && businessDay.state === "ready");
  const financeQuery = useFinance({ enabled: canReceivables });
  const documentsQuery = useDocuments({ enabled: canDocuments });
  const integrationsQuery = useIntegrationConnections();
  const approvalsQuery = useQuery({ queryKey: ["agent-tool-operations"], queryFn: () => agentExecutionService.operations(), staleTime: 15_000, enabled: canSofia });

  const tasks = useMemo(() => records(tasksQuery.data), [tasksQuery.data]);
  const conversations = useMemo(() => records(conversationsQuery.data), [conversationsQuery.data]);
  const appointments = useMemo(() => calendarQuery.data ?? [], [calendarQuery.data]);
  const finance = useMemo(() => records(financeQuery.data), [financeQuery.data]);
  const documents = useMemo(() => records(documentsQuery.data), [documentsQuery.data]);
  const isLoading =
    accessLoading ||
    tasksQuery.isLoading ||
    conversationsQuery.isLoading ||
    calendarQuery.isLoading ||
    financeQuery.isLoading ||
    documentsQuery.isLoading;

  // FUSO-TELAS: o resumo do financeiro usa o dia da EMPRESA (sem o fuso lido, "" e nenhuma janela de dias é contada).
  const businessToday = businessDay.today;
  const summary = useMemo(() => {
    const openTasks = tasks.filter(
      (item) => !["concluida", "concluída", "done", "closed"].includes(normalizedStatus(item)),
    );
    const unreadConversations = conversations.filter(
      (item) => number(item, "unreadCount") > 0 || item.unread === true,
    );
    // F3-FIX12: "cobranças vencidas" são contas a receber; conta a pagar vencida não é cobrança.
    const overdueFinance = finance.filter((item) =>
      item.direction !== "pagar" && ["vencida", "overdue"].includes(normalizedStatus(item)),
    );
    const reviewDocuments = documents.filter((item) =>
      ["review", "revisao", "revisão", "pending_review"].includes(normalizedStatus(item)),
    );
    // A lista já é do dia (o servidor filtra pelo período); cancelado não conta. Ordem: início e id (estável).
    const todayAppointments = appointments
      .filter((item) => item.status !== "cancelado")
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id));
    // F3-FIX12: só contas a receber, em centavos inteiros; "A receber" pelo que falta pagar.
    const financeSummary = summarizeInvoices(financeQuery.data ?? [], { days: null, today: businessToday });
    const received = centsToReais(financeSummary.paidRevenueCents);
    const pending = centsToReais(financeSummary.openReceivableCents);
    return {
      openTasks,
      unreadConversations,
      overdueFinance,
      reviewDocuments,
      todayAppointments,
      received,
      pending,
    };
  }, [appointments, businessToday, conversations, documents, finance, financeQuery.data, tasks]);

  const attention = [
    {
      count: (approvalsQuery.data ?? []).filter((operation) => operation.status === "pending_approval").length,
      label: "ações da Sofia aguardando aprovação",
      href: "/dashboard/aprovacoes",
      icon: ShieldCheck,
      tone: "text-violet-700 bg-violet-50",
    },
    {
      count: summary.unreadConversations.length,
      label: "conversas aguardando resposta",
      href: "/dashboard/mensagens",
      icon: MessageCircle,
      tone: "text-rose-600 bg-rose-50",
    },
    {
      count: summary.overdueFinance.length,
      label: "cobranças vencidas",
      href: "/dashboard/financeiro",
      icon: CircleDollarSign,
      tone: "text-amber-700 bg-amber-50",
    },
    {
      count: summary.openTasks.length,
      label: "tarefas em aberto",
      href: "/dashboard/tarefas",
      icon: ListChecks,
      tone: "text-sky-700 bg-sky-50",
    },
    {
      count: summary.reviewDocuments.length,
      label: "documentos para revisar",
      href: "/dashboard/documentos",
      icon: FileText,
      tone: "text-slate-700 bg-slate-100",
    },
  ].filter((item) => item.count > 0);

  const firstName = user?.name?.trim().split(/\s+/u)[0] || "";
  const integrationRows = useMemo(() => {
    const connections = integrationsQuery.data ?? [];
    const preferred = [
      "meta_whatsapp",
      "focus_nfe",
      "resend",
      "smtp",
    ];
    const rows = preferred.map((providerId) => ({
      providerId,
      connection: connections.find((item) => item.providerId === providerId),
    }));
    const unique = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const label = providerLabels[row.providerId];
      if (label && (!unique.has(label) || row.connection?.status === "connected"))
        unique.set(label, row);
    }
    return [...unique.entries()].slice(0, 4);
  }, [integrationsQuery.data]);

  return (
    <section className="space-y-5" aria-labelledby="operational-overview-title">
      <div className="flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
        <div>
          <h1
            id="operational-overview-title"
            className="text-3xl font-semibold tracking-tight text-foreground"
          >
            {greetingForHour(hourIn(businessDay.timeZone))}{firstName ? `, ${firstName}` : ""}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Aqui está o que precisa da sua atenção hoje.
          </p>
        </div>
        <div className="flex flex-col gap-3 rounded-xl border bg-card p-4 sm:flex-row sm:items-center sm:justify-between xl:min-w-[480px]">
          <div className="flex items-center gap-3">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
              <Sparkles className="h-5 w-5" />
            </span>
            <div>
              <p className="font-medium">Sofia, sua assistente de IA</p>
              <p className="text-sm text-muted-foreground">Peça um resumo ou solicite uma ação.</p>
            </div>
          </div>
          <Button asChild>
            <Link to="/dashboard/sofia">
              <MessageCircle className="h-4 w-4" />
              Falar com a Sofia
            </Link>
          </Button>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <OverviewPanel title="O que precisa da sua atenção" icon={ListChecks}>
          {isLoading ? (
            <OverviewSkeleton />
          ) : attention.length === 0 ? (
            <HonestEmpty
              title="Nenhuma pendência urgente"
              description={seesEverything ? "Quando algo precisar de você, aparecerá aqui." : "Nas áreas que o seu perfil vê, nada precisa de você agora."}
            />
          ) : (
            <div className="divide-y">
              {attention.map((item) => (
                <AttentionRow key={item.label} {...item} />
              ))}
            </div>
          )}
        </OverviewPanel>

        <OverviewPanel
          title="Conversas de hoje"
          icon={MessageCircle}
          action={
            canInbox ? <Button asChild size="sm" variant="outline">
              <Link to="/dashboard/mensagens">Ver conversas</Link>
            </Button> : undefined
          }
        >
          {accessLoading || conversationsQuery.isLoading ? (
            <OverviewSkeleton />
          ) : !canInbox ? (
            <HonestEmpty title={RESTRICTED} description="Você não vê as conversas. Peça acesso a quem administra a empresa." restricted />
          ) : conversations.length === 0 ? (
            <HonestEmpty
              title="Nenhuma conversa recebida"
              description="Conecte seu WhatsApp para receber conversas aqui."
              action="Conectar WhatsApp"
              href="/dashboard/whatsapp"
            />
          ) : (
            <div className="divide-y">
              {conversations.slice(0, 4).map((item) => (
                <Link
                  key={item.id}
                  to="/dashboard/mensagens"
                  className="flex items-center justify-between gap-3 py-3 text-sm hover:text-primary"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">
                      {text(item, "contactName", "name", "phone") || "Conversa"}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {number(item, "unreadCount") > 0
                        ? `${number(item, "unreadCount")} mensagens novas`
                        : "Abrir atendimento"}
                    </span>
                  </span>
                  <ArrowRight className="h-4 w-4 shrink-0" />
                </Link>
              ))}
            </div>
          )}
        </OverviewPanel>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <OverviewPanel
          title="Agenda"
          icon={CalendarDays}
          action={
            canCalendar ? <Button asChild size="sm" variant="outline">
              <Link to="/dashboard/agenda">Ver agenda</Link>
            </Button> : undefined
          }
        >
          {accessLoading || calendarQuery.isLoading ? (
            <OverviewSkeleton compact />
          ) : !canCalendar ? (
            <HonestEmpty compact title={RESTRICTED} description="Você não vê a agenda. Peça acesso a quem administra a empresa." restricted />
          ) : summary.todayAppointments.length === 0 ? (
            <HonestEmpty
              compact
              title="Nenhum compromisso para hoje"
              description="Sua agenda está livre."
            />
          ) : (
            <div className="space-y-3">
              {summary.todayAppointments.slice(0, 3).map((item) => (
                <div key={item.id} className="flex items-center justify-between gap-3 text-sm">
                  <span className="truncate font-medium">
                    {item.title || "Compromisso"}
                  </span>
                  <time className="shrink-0 text-muted-foreground" dateTime={item.startsAt}>
                    {timeBr(item.startsAt, companyZone)}
                  </time>
                </div>
              ))}
            </div>
          )}
        </OverviewPanel>

        <OverviewPanel
          title="Financeiro"
          icon={CircleDollarSign}
          action={
            canReceivables ? <Button asChild size="sm" variant="outline">
              <Link to="/dashboard/financeiro">Ver financeiro</Link>
            </Button> : undefined
          }
        >
          {accessLoading || financeQuery.isLoading ? (
            <OverviewSkeleton compact />
          ) : !canReceivables ? (
            <HonestEmpty compact title={RESTRICTED} description="Você não vê as contas a receber. Peça acesso a quem administra a empresa." restricted />
          ) : finance.length === 0 ? (
            <HonestEmpty
              compact
              title="Resumo ainda indisponível"
              description="Cadastre suas contas para acompanhar o financeiro."
              action="Abrir financeiro"
              href="/dashboard/financeiro"
            />
          ) : (
            <div className="space-y-3 text-sm">
              <InvoiceTruncatedNotice truncated={financeQuery.truncated} />
              <SummaryLine label="Recebido" value={money(summary.received)} />
              <SummaryLine label="A receber" value={money(summary.pending)} />
            </div>
          )}
        </OverviewPanel>

        <OverviewPanel
          title="Integrações"
          icon={Plug}
          action={
            <Button asChild size="sm" variant="outline">
              <Link to="/dashboard/configuracoes/integracoes">Ver integrações</Link>
            </Button>
          }
        >
          {integrationsQuery.isLoading ? (
            <OverviewSkeleton compact />
          ) : (
            <div className="divide-y">
              {integrationRows.map(([label, row]) => {
                const connected = row.connection?.status === "connected";
                return (
                  <div key={label} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <span className="flex items-center gap-2">
                      <span
                        className={cn(
                          "flex h-5 w-5 items-center justify-center rounded-full",
                          connected
                            ? "bg-emerald-100 text-emerald-700"
                            : "bg-muted text-muted-foreground",
                        )}
                      >
                        {connected ? <Check className="h-3 w-3" /> : <Plug className="h-3 w-3" />}
                      </span>
                      {label}
                    </span>
                    <span className={connected ? "text-emerald-700" : "text-muted-foreground"}>
                      {connected ? "Funcionando" : "Aguardando conexão"}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </OverviewPanel>
      </div>
    </section>
  );
}

function OverviewPanel({
  title,
  icon: Icon,
  action,
  children,
}: {
  title: string;
  icon: typeof Plug;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="rounded-xl shadow-none">
      <CardHeader className="flex flex-row items-center justify-between gap-3 border-b py-4">
        <CardTitle className="flex items-center gap-2 text-base">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/10 text-primary">
            <Icon className="h-4 w-4" />
          </span>
          {title}
        </CardTitle>
        {action}
      </CardHeader>
      <CardContent className="min-h-40 py-3">{children}</CardContent>
    </Card>
  );
}

function AttentionRow({
  count,
  label,
  href,
  icon: Icon,
  tone,
}: {
  count: number;
  label: string;
  href: string;
  icon: typeof Plug;
  tone: string;
}) {
  return (
    <Link to={href} className="flex items-center gap-3 py-3 group">
      <span className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-full", tone)}>
        <Icon className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1 text-sm">
        <strong>{count}</strong> {label}
      </span>
      <span className="flex items-center gap-1 text-xs font-medium text-primary">
        Resolver
        <ArrowRight className="h-3 w-3 transition-transform group-hover:translate-x-0.5" />
      </span>
    </Link>
  );
}

function HonestEmpty({
  title,
  description,
  action,
  href,
  compact = false,
  restricted = false,
}: {
  title: string;
  description: string;
  action?: string;
  href?: string;
  compact?: boolean;
  restricted?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center text-center",
        compact ? "min-h-28" : "min-h-52",
      )}
    >
      <span className="mb-3 flex h-10 w-10 items-center justify-center rounded-full border text-muted-foreground">
        {restricted ? <Lock className="h-5 w-5" /> : <Check className="h-5 w-5" />}
      </span>
      <p className="text-sm font-medium">{title}</p>
      <p className="mt-1 max-w-sm text-xs text-muted-foreground">{description}</p>
      {action && href ? (
        <Button asChild size="sm" variant="outline" className="mt-3">
          <Link to={href}>{action}</Link>
        </Button>
      ) : null}
    </div>
  );
}

function OverviewSkeleton({ compact = false }: { compact?: boolean }) {
  return (
    <div className={cn("space-y-3 py-3", compact ? "min-h-24" : "min-h-44")}>
      {Array.from({ length: compact ? 2 : 4 }).map((_, index) => (
        <Skeleton key={index} className="h-9 w-full" />
      ))}
    </div>
  );
}

function SummaryLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b py-2 last:border-0">
      <span className="text-muted-foreground">{label}</span>
      <strong>{value}</strong>
    </div>
  );
}
