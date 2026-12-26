import { useMemo, useState } from "react";
import { useBusinessDay } from "@/hooks/useBusinessDay";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import {
  AlertCircle,
  Bot,
  BrainCircuit,
  CheckSquare,
  ChevronRight,
  Image,
  Lightbulb,
  MessageCircle,
  Mic2,
  Plug,
  X,
} from "lucide-react";
import { useCompanyZone } from "@/contexts/company-zone";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { useCreateTask, useFinance, useTasks } from "@/services/hooks";
import { addDays, dateBr, dayOf, startOfDayIso, timeBr } from "@/features/appointments/api";
import { useAppointments } from "@/features/appointments/hooks";
import { useOpportunityOptions } from "@/features/crm/lookups";
import { RECORD_PARAM } from "@/features/search/useRecordFromUrl";
import type { Invoice } from "@/features/finance/invoice-view";
import { InvoiceTruncatedNotice } from "@/features/finance/InvoiceTruncatedNotice";
import type { Task } from "@/types/sofia";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useAccess } from "@/features/access/useAccess";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { allListsEmpty, combineQueries } from "@/components/ds/combineQueries";
import { observabilityService } from "@/services/observability.service";

type SuggestionKind = "lead-without-task" | "low-stock" | "overdue-invoice" | "unconfirmed-appointment" | "stale-client";

interface Suggestion {
  id: string;
  kind: SuggestionKind;
  title: string;
  description: string;
  refId: string;
}

const useIgnored = create<{ ids: string[]; add: (id: string) => void }>()(
  persist((set) => ({ ids: [], add: (id) => set((s) => ({ ids: [...s.ids, id] })) }), { name: "sofia.ignored" }),
);

const KIND_META: Record<SuggestionKind, { label: string; tone: string }> = {
  "lead-without-task": { label: "Oportunidade sem tarefa", tone: "bg-blue-100 text-blue-700" },
  "low-stock": { label: "Estoque baixo", tone: "bg-amber-100 text-amber-700" },
  "overdue-invoice": { label: "Fatura vencida", tone: "bg-rose-100 text-rose-700" },
  "unconfirmed-appointment": { label: "Agendamento pendente", tone: "bg-violet-100 text-violet-700" },
  "stale-client": { label: "Cliente parado", tone: "bg-slate-100 text-slate-700" },
};

const CAPABILITY_LABEL = { llm: "Conversa", rag: "Consulta aos dados", stt: "Ouvir áudio", tts: "Falar com voz", vision: "Ver imagens", document: "Ler documentos" } as const;

const NO_APPOINTMENTS: never[] = [];

export function SofiaAiPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Sofia");

  const navigate = useNavigate();
  const brainQuery = useQuery({
    queryKey: ["sofia", "cerebrosofia", "runtime"],
    queryFn: observabilityService.sofiaSnapshot,
    staleTime: 30_000,
    retry: false,
  });
  // F1-FIX9: só pede a fonte que o perfil vê; o servidor daria 403 e a tela inteira cairia.
  const { can } = useAccess();
  // F2-I4: o "lead" é a oportunidade aberta do funil novo (`/api/crm`). Pessoas não têm mais status
  // "Lead" e o catálogo não tem saldo de estoque (o estoque baixo volta com o estoque novo, F5).
  const canSales = can("sales");
  const canTasks = can("tasks");
  const canFinance = can("finance_receivables") || can("finance_payables");
  const canCalendar = can("calendar");
  // F1-FIX12 item C: "Criar tarefa" só para quem pode criar tarefa (o servidor negaria com 403).
  const canCreateTask = can("tasks", "create");
  const opportunitiesQuery = useOpportunityOptions({ enabled: canSales });
  const tasksQuery = useTasks({ enabled: canTasks });
  const financeQuery = useFinance({ enabled: canFinance });
  const { data: opportunities = [] } = opportunitiesQuery;
  const { data: tasksData = [] } = tasksQuery;
  const { data: invoicesData = [] } = financeQuery;
  const createTask = useCreateTask();
  const tasks = tasksData as Task[];
  const invoices = invoicesData as Invoice[];
  // F5-L1 (G-28): a agenda nova (/api/appointments), só o dia de hoje da empresa, com o gate calendar.view.
  const businessDay = useBusinessDay();
  const agendaToday = businessDay.today || "1970-01-01";
  const calendarQuery = useAppointments({ from: startOfDayIso(agendaToday, companyZone), to: startOfDayIso(addDays(agendaToday, 1), companyZone) }, canCalendar && businessDay.state === "ready");
  const { data: appointments = NO_APPOINTMENTS } = calendarQuery;
  // F1-B7: a Sofia lê a empresa inteira para sugerir; a tela espera as fontes e explica quando
  // ainda não há nada da empresa para ela olhar (os cartões de configuração continuam na tela).
  // F1-FIX12: cada fonte entra com o MESMO `enabled` do hook; desligada não segura a tela.
  const sofiaQuery = combineQueries([
    { query: brainQuery, enabled: true },
    { query: opportunitiesQuery, enabled: canSales },
    { query: tasksQuery, enabled: canTasks },
    { query: financeQuery, enabled: canFinance },
    { query: calendarQuery, enabled: canCalendar && businessDay.state === "ready" },
  ]);
  const ignored = useIgnored((s) => s.ids);
  const ignore = useIgnored((s) => s.add);

  const [tab, setTab] = useState<"all" | SuggestionKind>("all");

  const suggestions = useMemo<Suggestion[]>(() => {
    const out: Suggestion[] = [];
    opportunities.forEach((o) => {
      const followed = tasks.some((t) => t.dealId === o.id || (o.partyId !== undefined && t.clientId === o.partyId));
      if (o.status === "aberta" && !followed) {
        out.push({
          id: `lead-${o.id}`,
          kind: "lead-without-task",
          title: o.contactName || o.title,
          description: `Oportunidade aberta (${o.stageName}) sem tarefa de acompanhamento.`,
          refId: o.id,
        });
      }
    });
    invoices.forEach((i) => {
      // F3-FIX12: "cobrar fatura vencida" é só conta a receber; conta a pagar vencida não é cobrança.
      if (i.direction !== "pagar" && i.status === "vencida") {
        out.push({
          id: `inv-${i.id}`,
          kind: "overdue-invoice",
          title: i.customer,
          description: `${i.description} · R$ ${i.amount.toFixed(2)}`,
          refId: i.id,
        });
      }
    });
    appointments.forEach((a) => {
      if (a.status === "agendado" && new Date(a.startsAt) > new Date()) {
        out.push({
          id: `appt-${a.id}`,
          kind: "unconfirmed-appointment",
          title: a.title,
          description: `Agendado para ${dateBr(dayOf(a.startsAt, companyZone))} às ${timeBr(a.startsAt, companyZone)}`,
          refId: a.id,
        });
      }
    });
    return out.filter((s) => !ignored.includes(s.id));
  }, [opportunities, tasks, invoices, appointments, ignored, companyZone]);

  const filtered = tab === "all" ? suggestions : suggestions.filter((s) => s.kind === tab);

  const handleCreateTask = (s: Suggestion) => {
    if (!canCreateTask) return;
    createTask.mutate(
      {
        title:
          s.kind === "lead-without-task" ? `Contatar ${s.title}` :
          s.kind === "low-stock" ? `Reabastecer ${s.title}` :
          s.kind === "overdue-invoice" ? `Cobrar ${s.title}` :
          `Confirmar ${s.title}`,
        owner: "Eu",
        priority: "Alta",
        status: "Pendente",
        ...(s.kind === "lead-without-task"
          ? { dealId: s.refId, clientId: opportunities.find((o) => o.id === s.refId)?.partyId }
          : {}),
      },
      {
        onSuccess: () => {
          toast.success("Tarefa criada");
          ignore(s.id);
        },
        onError: () => toast.error("Não foi possível criar a tarefa"),
      },
    );
  };

  const handleWhatsApp = (s: Suggestion) => {
    toast.info("Abra a conversa no WhatsApp da empresa para enviar a mensagem.");
    if (s.kind === "unconfirmed-appointment") navigate("/dashboard/agenda");
    else navigate("/whatsapp");
  };

  const handleDetail = (s: Suggestion) => {
    if (s.kind === "lead-without-task") navigate(`/dashboard/funil?${new URLSearchParams({ [RECORD_PARAM]: s.refId }).toString()}`);
    else if (s.kind === "low-stock") navigate("/inventory");
    else if (s.kind === "overdue-invoice") navigate("/dashboard/financeiro");
    else if (s.kind === "unconfirmed-appointment") navigate("/dashboard/agenda");
  };

  const countByKind = suggestions.reduce<Record<string, number>>((acc, s) => {
    acc[s.kind] = (acc[s.kind] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <div className="space-y-6">
      <PageHeader
        title="Assistente de IA — Sofia"
        description="Central da inteligência, voz, canais, automações e sugestões da sua operação."
        actions={
          <Badge variant="outline" className="gap-1 rounded-full">
            <Bot className="h-3.5 w-3.5" aria-hidden="true" />
            {brainQuery.data?.runtime?.brain?.name ?? "Cerebrosofia"} · {brainQuery.data?.runtime?.capabilities?.find((item) => item.id === "llm")?.status === "operational" ? "operacional" : "verificando"}
          </Badge>
        }
      />

      <ScreenBody
        query={sofiaQuery}
        loadingTitle="Carregando a Sofia…"
        isEmpty={allListsEmpty}
        keepContentWhenEmpty
        empty={{
          title: "A Sofia ainda não tem dados da empresa",
          description: "Quando houver clientes, tarefas, lançamentos ou agendamentos, as sugestões aparecem aqui.",
          action: { label: "Cadastrar um cliente", to: "/dashboard/contatos?novo=1" },
        }}
      >

      {canFinance && <InvoiceTruncatedNotice truncated={financeQuery.truncated} />}

      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className="flex items-start gap-3">
            <div className="rounded-lg bg-primary/10 p-2 text-primary"><BrainCircuit className="h-5 w-5" /></div>
            <div>
              <p className="font-semibold">Cerebrosofia</p>
              <p className="text-sm text-muted-foreground">O que a Sofia usa para conversar e consultar os dados da sua empresa. Cada empresa só vê os seus.</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {(["llm", "rag", "stt", "tts", "vision", "document"] as const).map((id) => {
              const capability = brainQuery.data?.runtime?.capabilities?.find((item) => item.id === id);
              const operational = capability?.status === "operational" || capability?.status === "configured";
              return <Badge key={id} variant={operational ? "default" : "secondary"}>{CAPABILITY_LABEL[id]} · {operational ? "ativo" : "indisponível"}</Badge>;
            })}
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <SofiaControlCard
          icon={BrainCircuit}
          title="Inteligência"
          description="Escolha qual inteligência a Sofia usa para responder."
          action="Configurar inteligência"
          onClick={() => navigate("/dashboard/configuracoes/integracoes")}
        />
        <SofiaControlCard
          icon={Mic2}
          title="Voz e áudio"
          description="Configure para a Sofia ouvir áudios e falar com voz."
          action="Configurar voz"
          onClick={() => navigate("/dashboard/configuracoes/integracoes")}
        />
        <SofiaControlCard
          icon={Image}
          title="Imagens e documentos"
          description="A Sofia interpreta anexos recebidos pelos canais conectados."
          action="Abrir documentos"
          onClick={() => navigate("/documentos")}
        />
        <SofiaControlCard
          icon={Plug}
          title="Canais"
          description="Conecte o WhatsApp oficial, o WhatsApp por QR Code e outros canais da empresa."
          action="Configurar canais"
          onClick={() => navigate("/dashboard/whatsapp")}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <div>
          <h2 className="font-semibold">Sugestões da Sofia</h2>
          <p className="text-sm text-muted-foreground">
            Ações calculadas com dados reais de contatos, estoque, agenda e financeiro.
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <FilterChip active={tab === "all"} onClick={() => setTab("all")} label="Todas" count={suggestions.length} />
        {(Object.keys(KIND_META) as SuggestionKind[]).map((k) => (
          <FilterChip
            key={k}
            active={tab === k}
            onClick={() => setTab(k)}
            label={KIND_META[k].label}
            count={countByKind[k] ?? 0}
          />
        ))}
      </div>

      {filtered.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-2 py-12 text-center text-muted-foreground">
            <Lightbulb className="h-8 w-8" />
            <p className="text-sm">Tudo em dia! Nenhuma sugestão pendente.</p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {filtered.map((s) => (
            <Card key={s.id}>
              <CardContent className="flex flex-wrap items-start justify-between gap-3 py-4">
                <div className="flex gap-3">
                  <div className="rounded-md bg-muted p-2">
                    <AlertCircle className="h-4 w-4 text-muted-foreground" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <p className="font-medium">{s.title}</p>
                      <Badge className={KIND_META[s.kind].tone}>{KIND_META[s.kind].label}</Badge>
                    </div>
                    <p className="mt-0.5 text-sm text-muted-foreground">{s.description}</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1">
                  {canCreateTask && (
                    <Button size="sm" variant="ghost" onClick={() => handleCreateTask(s)}>
                      <CheckSquare className="mr-1 h-3.5 w-3.5" /> Criar tarefa
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => handleWhatsApp(s)}>
                    <MessageCircle className="mr-1 h-3.5 w-3.5" /> WhatsApp
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => handleDetail(s)}>
                    <ChevronRight className="mr-1 h-3.5 w-3.5" /> Ver detalhe
                  </Button>
                  {/* Só um ícone: sem rótulo, um leitor de tela anuncia "botão" e o
                      usuário descarta a sugestão sem saber o que apertou. */}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-muted-foreground"
                    aria-label={`Ignorar sugestão: ${s.title}`}
                    title="Ignorar sugestão"
                    onClick={() => { ignore(s.id); toast("Sugestão ignorada"); }}
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      </ScreenBody>
    </div>
  );
}

function SofiaControlCard({
  icon: Icon,
  title,
  description,
  action,
  onClick,
}: {
  icon: typeof Bot;
  title: string;
  description: string;
  action: string;
  onClick: () => void;
}) {
  return (
    <Card className="rounded-2xl border-border/80 shadow-sm transition-shadow hover:shadow-md">
      <CardContent className="flex h-full flex-col p-5">
        <div className="mb-4 w-fit rounded-xl border border-border bg-background p-2.5 text-primary">
          <Icon className="h-5 w-5" />
        </div>
        <h2 className="font-semibold">{title}</h2>
        <p className="mt-1 flex-1 text-sm leading-relaxed text-muted-foreground">{description}</p>
        <Button variant="ghost" className="mt-4 justify-between px-0 text-primary" onClick={onClick}>
          {action}
          <ChevronRight className="h-4 w-4" />
        </Button>
      </CardContent>
    </Card>
  );
}

function FilterChip({ active, label, count, onClick }: { active: boolean; label: string; count: number; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`rounded-full border px-3 py-1 text-xs transition-colors ${active ? "border-foreground bg-foreground text-background" : "border-border bg-background text-muted-foreground hover:text-foreground"}`}
    >
      {/* opacity-70 sobre este fundo dava 2,88:1. A contagem é informação, não
          decoração: fica no mesmo tom do rótulo. */}
      {label} {count > 0 && <span className="ml-1 font-normal">({count})</span>}
    </button>
  );
}
