import { Activity, CalendarClock, CheckCircle2, MessageSquare, TrendingUp } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/common/EmptyState";
import { useCalendar, useDeals, useFinance, useTasks, useWhatsapp } from "@/services/hooks";

type RecordLike = Record<string, unknown> & { id: string };

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function statusOf(record: RecordLike): string {
  return asString(record.status).toLowerCase();
}

function isToday(value: unknown) {
  const iso = asString(value);
  if (!iso) return false;
  const d = new Date(iso);
  const n = new Date();
  return (
    Number.isFinite(d.getTime()) &&
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate()
  );
}

function isClosedDeal(record: RecordLike): boolean {
  const raw = [record.title, record.stage, record.status, record.columnTitle]
    .map(asString)
    .join(" ");
  return /ganh|perd|won|lost|closed/i.test(raw);
}

function toRecords<T extends { id?: string }>(items: T[] | undefined): RecordLike[] {
  return (items ?? []).map((item) => item as unknown as RecordLike);
}

export function PulseWidget() {
  const { data: tasksData } = useTasks();
  const { data: whatsappData } = useWhatsapp();
  const { data: dealsData } = useDeals();
  const { data: financeData } = useFinance();
  const { data: calendarData } = useCalendar();
  const tasks = toRecords(tasksData);
  const conversations = toRecords(whatsappData);
  const deals = toRecords(dealsData);
  const invoices = toRecords(financeData);
  const appointments = toRecords(calendarData);

  const now = Date.now();

  const openConversations = conversations.filter((c) => asNumber(c.unreadCount) > 0).length;
  const pendingTasks = tasks.filter((t) => !["concluida", "concluída", "done", "closed"].includes(statusOf(t))).length;
  const overdueTasks = tasks.filter((t) => {
    const dueAt = Date.parse(asString(t.dueAt));
    return !["concluida", "concluída", "done", "closed"].includes(statusOf(t)) && Number.isFinite(dueAt) && dueAt < now;
  }).length;
  const openDeals = deals.filter((deal) => !isClosedDeal(deal)).length;
  const overdueInvoices = invoices.filter((i) => ["vencida", "overdue"].includes(statusOf(i))).length;
  const openInvoices = invoices.filter((i) => ["aberta", "open", "pending"].includes(statusOf(i))).length;
  const todayAppointments = appointments.filter((a) => isToday(a.startAt) || isToday(a.date)).length;
  const confirmedToday = appointments.filter(
    (a) => (isToday(a.startAt) || isToday(a.date)) && ["confirmado", "confirmed"].includes(statusOf(a)),
  ).length;

  const items: { label: string; value: number; detail: string; icon: typeof Activity }[] = [
    {
      label: "Conversas com nao lidas",
      value: openConversations,
      detail: `${conversations.length} conversas ativas`,
      icon: MessageSquare,
    },
    {
      label: "Tarefas pendentes",
      value: pendingTasks,
      detail: overdueTasks > 0 ? `${overdueTasks} em atraso` : "nenhuma em atraso",
      icon: CheckCircle2,
    },
    {
      label: "Oportunidades abertas",
      value: openDeals,
      detail: `${deals.length} no funil`,
      icon: TrendingUp,
    },
    {
      label: "Faturas em aberto",
      value: openInvoices + overdueInvoices,
      detail:
        overdueInvoices > 0
          ? `${overdueInvoices} vencidas`
          : `${openInvoices} a vencer`,
      icon: Activity,
    },
    {
      label: "Compromissos hoje",
      value: todayAppointments,
      detail:
        todayAppointments === 0
          ? "sem compromissos"
          : `${confirmedToday} confirmados`,
      icon: CalendarClock,
    },
  ];

  const hasAny = items.some((i) => i.value > 0);

  return (
    <Card className="sofia-surface rounded-lg">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Activity className="h-4 w-4 text-primary" /> Pulso operacional
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {!hasAny ? (
          <EmptyState
            title="Sem atividade no momento"
            description="Assim que houver tarefas, conversas ou negociacoes, elas aparecem aqui."
          />
        ) : (
          items.map(({ label, value, detail, icon: Icon }) => (
            <div key={label} className="rounded-lg border border-border bg-secondary/50 p-4">
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-muted-foreground">{label}</p>
                <Icon className="h-4 w-4 text-primary" />
              </div>
              <p className="mt-2 text-2xl font-semibold">{value}</p>
              <p className="mt-1 text-xs text-muted-foreground">{detail}</p>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}
