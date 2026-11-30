import { useMemo } from "react";
import { Link } from "react-router";
import { Activity, ArrowRight } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/common/EmptyState";
import { useContacts } from "@/services/hooks/useContacts";
import { useDeals, useFinance, useTasks } from "@/services/hooks";

interface Item {
  id: string;
  title: string;
  detail: string;
  when: number;
  href: string;
}

type RecordLike = Record<string, unknown> & { id: string };

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseTime(value: unknown): number | null {
  const raw = asString(value);
  if (!raw) return null;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : null;
}

const rel = (ts: number) => {
  const diff = Date.now() - ts;
  const m = Math.round(diff / 60000);
  if (m < 1) return "agora";
  if (m < 60) return `ha ${m}min`;
  const h = Math.round(m / 60);
  if (h < 24) return `ha ${h}h`;
  const d = Math.round(h / 24);
  return `ha ${d}d`;
};

export function ActivityFeed() {
  const { data: contactsData } = useContacts();
  const { data: tasksData } = useTasks();
  const { data: financeData } = useFinance();
  const { data: dealsData } = useDeals();
  const clients = useMemo(() => (contactsData ?? []) as unknown as RecordLike[], [contactsData]);
  const tasks = useMemo(() => (tasksData ?? []) as unknown as RecordLike[], [tasksData]);
  const invoices = useMemo(() => (financeData ?? []) as unknown as RecordLike[], [financeData]);
  const deals = useMemo(() => (dealsData ?? []) as unknown as RecordLike[], [dealsData]);

  const items = useMemo<Item[]>(() => {
    const arr: Item[] = [];
    for (const c of clients) {
      const ts = parseTime(c.createdAt);
      if (ts) {
        arr.push({
          id: `contact-${c.id}`,
          title: `Novo contato: ${asString(c.name) || "Sem nome"}`,
          detail: asString(c.company) || asString(c.email) || asString(c.phone) || "-",
          when: ts,
          href: "/dashboard/contatos",
        });
      }
    }
    for (const inv of invoices) {
      const ts = parseTime(inv.createdAt);
      if (ts) {
        arr.push({
          id: `inv-${inv.id}`,
          title: `Fatura ${asString(inv.status) || "registrada"}: ${asString(inv.customer) || asString(inv.name) || "Cliente"}`,
          detail: asString(inv.description) || asString(inv.notes) || "-",
          when: ts,
          href: "/dashboard/financeiro",
        });
      }
    }
    for (const task of tasks) {
      const ts = parseTime(task.dueAt);
      if (ts) {
        arr.push({
          id: `task-${task.id}`,
          title: `Tarefa (${asString(task.status) || "aberta"}): ${asString(task.title) || "Sem titulo"}`,
          detail: `${asString(task.owner) || "Sem responsavel"} - ${asString(task.priority) || "sem prioridade"}`,
          when: ts,
          href: "/dashboard/tarefas",
        });
      }
    }
    for (const deal of deals.slice(0, 10)) {
      const value = asNumber(deal.value) || asNumber(deal.amount) || asNumber(deal.total);
      const ts =
        parseTime(deal.lastInteraction) ??
        parseTime(deal.updatedAt) ??
        parseTime(deal.createdAt) ??
        Date.now();
      arr.push({
        id: `deal-${deal.id}`,
        title: `${asString(deal.stage) || asString(deal.status) || "Oportunidade"}: ${asString(deal.company) || asString(deal.name) || "Sem empresa"}`,
        detail: `${asString(deal.contact) || asString(deal.customer) || "Contato"} - R$ ${value.toLocaleString("pt-BR")}`,
        when: ts,
        href: "/dashboard/vendas",
      });
    }
    return arr.sort((a, b) => b.when - a.when).slice(0, 10);
  }, [clients, tasks, invoices, deals]);

  return (
    <Card className="sofia-surface rounded-lg">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Activity className="h-4 w-4 text-primary" /> Atividades recentes
        </CardTitle>
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          <EmptyState
            title="Sem atividades ainda"
            description="Ao criar contatos, tarefas, oportunidades ou faturas, elas aparecem aqui."
          />
        ) : (
          <ul className="divide-y divide-border">
            {items.map((i) => (
              <li key={i.id} className="py-3">
                <Link
                  to={i.href}
                  className="group flex items-start justify-between gap-3 hover:text-primary"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground group-hover:text-primary">
                      {i.title}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">{i.detail}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                    <span>{rel(i.when)}</span>
                    <ArrowRight className="h-3 w-3 opacity-0 transition group-hover:opacity-100" />
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
