import { useMemo } from "react";
import { Link } from "react-router";
import { ArrowUpRight, CircleDollarSign, ListChecks, MessagesSquare, Target, Users } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { useContacts } from "@/services/hooks/useContacts";
import { useDeals, useFinance, useTasks, useWhatsapp } from "@/services/hooks";

type RecordLike = Record<string, unknown> & { id: string };

function fmtBRL(v: number) {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function statusOf(record: RecordLike): string {
  return typeof record.status === "string" ? record.status.toLowerCase() : "";
}

function amountOf(record: RecordLike): number {
  return asNumber(record.amount) || asNumber(record.value) || asNumber(record.total);
}

export function SmartCards() {
  const { data: contactsData } = useContacts();
  const { data: tasksData } = useTasks();
  const { data: financeData } = useFinance();
  const { data: dealsData } = useDeals();
  const { data: whatsappData } = useWhatsapp();
  const clients = useMemo(() => (contactsData ?? []) as unknown as RecordLike[], [contactsData]);
  const tasks = useMemo(() => (tasksData ?? []) as unknown as RecordLike[], [tasksData]);
  const invoices = useMemo(() => (financeData ?? []) as unknown as RecordLike[], [financeData]);
  const deals = useMemo(() => (dealsData ?? []) as unknown as RecordLike[], [dealsData]);
  const conversations = useMemo(() => (whatsappData ?? []) as unknown as RecordLike[], [whatsappData]);

  const stats = useMemo(() => {
    const leads = clients.filter((c) => ["lead", "prospect"].includes(statusOf(c))).length;
    const openTasks = tasks.filter((t) => !["concluida", "concluída", "done", "closed"].includes(statusOf(t))).length;
    const pipelineValue = deals.reduce((acc, deal) => acc + amountOf(deal), 0);
    const openInv = invoices
      .filter((i) => ["aberta", "vencida", "open", "overdue", "pending"].includes(statusOf(i)))
      .reduce((a, i) => a + amountOf(i), 0);
    return {
      contacts: clients.length,
      leads,
      openTasks,
      deals: deals.length,
      pipelineValue,
      openInv,
      conversations: conversations.length,
    };
  }, [clients, tasks, deals, invoices, conversations]);

  const cards = [
    {
      href: "/dashboard/contatos",
      icon: Users,
      label: "Contatos",
      value: stats.contacts.toString(),
      hint: `${stats.leads} leads ativos`,
    },
    {
      href: "/dashboard/vendas",
      icon: Target,
      label: "Funil",
      value: stats.deals.toString(),
      hint: `${fmtBRL(stats.pipelineValue)} em oportunidades`,
    },
    {
      href: "/dashboard/tarefas",
      icon: ListChecks,
      label: "Tarefas abertas",
      value: stats.openTasks.toString(),
      hint: `${tasks.length} no total`,
    },
    {
      href: "/dashboard/financeiro",
      icon: CircleDollarSign,
      label: "A receber",
      value: fmtBRL(stats.openInv),
      hint: `${invoices.length} faturas`,
    },
    {
      href: "/dashboard/mensagens",
      icon: MessagesSquare,
      label: "Atendimento",
      value: stats.conversations.toString(),
      hint: "conversas no WhatsApp",
    },
  ];

  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
      {cards.map((c) => {
        const Icon = c.icon;
        return (
          <Link key={c.label} to={c.href} className="group">
            <Card className="sofia-surface h-full rounded-lg transition hover:border-primary/40">
              <CardContent className="space-y-3 p-5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm text-muted-foreground">{c.label}</p>
                  <span className="inline-flex h-8 w-8 items-center justify-center rounded-md bg-secondary text-primary">
                    <Icon className="h-4 w-4" />
                  </span>
                </div>
                <div>
                  <p className="text-2xl font-semibold text-foreground">{c.value}</p>
                  <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                    {c.hint}
                    <ArrowUpRight className="h-3 w-3 opacity-0 transition group-hover:opacity-100" />
                  </p>
                </div>
              </CardContent>
            </Card>
          </Link>
        );
      })}
    </div>
  );
}
