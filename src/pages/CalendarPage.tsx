import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { CalendarDays, MessageCircle, Plus, Target } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Field } from "@/components/ds/Field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { EmptyState } from "@/components/common/EmptyState";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { useAccess } from "@/features/access/useAccess";
import {
  type Appointment,
  type AppointmentOrigin,
  type AppointmentStatus,
  type AppointmentType,
} from "@/stores/calendarStore";
import { useTeamStore } from "@/stores/teamStore";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";
import { useWhatsappStore } from "@/stores/whatsappStore";
import { useWhatsAppChannelPreferenceStore } from "@/stores/whatsappChannelPreferenceStore";
import { useHolidays } from "@/services/hooks/useHolidays";
import { isHoliday } from "@/services/public-apis/holidays.service";
import { useCalendarHooks, useCreateTask } from "@/services/hooks";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { useDraftForm } from "@/features/drafts/useDraftForm";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { useEntityCrud } from "@/services/hooks/useEntityCrud";
import { usePartyClients } from "@/features/parties/lookups";
import { useCatalogProducts } from "@/features/catalog/lookups";
import { useOpportunityOptions } from "@/features/crm/lookups";
import { createOpportunity } from "@/features/crm/api";
import { ApiError } from "@/lib/http/ApiError";
import { usePageTitle } from "@/hooks/usePageTitle";
import { runtime } from "@/config/runtime";
import { TeamApiClient } from "@/services/team.service";
import type { TeamMember } from "@/stores/teamStore";
import { toLocalDateTimeInput } from "@/lib/date-fields";

const STATUS_LABEL: Record<AppointmentStatus, string> = {
  agendado: "Agendado",
  confirmado: "Confirmado",
  concluido: "Concluído",
  cancelado: "Cancelado",
  faltou: "Não compareceu",
};

const STATUS_COLOR: Record<AppointmentStatus, string> = {
  agendado: "bg-slate-100 text-slate-700",
  confirmado: "bg-emerald-100 text-emerald-700",
  concluido: "bg-blue-100 text-blue-700",
  cancelado: "bg-rose-100 text-rose-700",
  faltou: "bg-amber-100 text-amber-800",
};

const TYPE_LABEL: Record<AppointmentType, string> = {
  reuniao: "Reunião",
  demo: "Demo",
  ligacao: "Ligação",
  visita: "Visita",
  servico: "Serviço",
  outro: "Outro",
};

const ORIGIN_LABEL: Record<AppointmentOrigin, string> = {
  manual: "Manual",
  crm: "CRM",
  inbox: "Inbox",
  tarefa: "Tarefa",
  modulo: "Módulo",
};

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

const startOfWeek = (d: Date) => {
  const s = new Date(d);
  s.setDate(d.getDate() - d.getDay());
  s.setHours(0, 0, 0, 0);
  return s;
};

const sameWeek = (a: Date, b: Date) => {
  const start = startOfWeek(b);
  const end = new Date(start);
  end.setDate(start.getDate() + 7);
  return a >= start && a < end;
};

const sameMonth = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();


export function CalendarPage() {
  usePageTitle("Agenda");
  const { items, isLoading, createAsync, update, updateAsync, remove } = useEntityCrud<Appointment>(useCalendarHooks);
  // F1-B7: a mesma consulta da lista (mesma chave, sem pedido a mais) decide o estado da tela.
  const appointmentsQuery = useCalendarHooks.useList();
  const { can } = useAccess();
  const canCreate = can("calendar", "create");
  const canEdit = can("calendar", "edit");
  const canDelete = can("calendar", "delete");
  const createTask = useCreateTask();
  // F2-I4: cliente, serviço e oportunidade vêm de pessoas (`/api/parties`), catálogo
  // (`/api/catalog/items`) e funil (`/api/crm`), só para quem pode vê-los.
  const { data: contactsData } = usePartyClients("customer", { enabled: can("customers", "view") });
  const { data: productsData } = useCatalogProducts({ enabled: can("products", "view") });
  const contacts = useMemo(() => contactsData ?? [], [contactsData]);
  const products = useMemo(() => productsData ?? [], [productsData]);
  const localTeam = useTeamStore((s) => s.members);
  const [apiTeam, setApiTeam] = useState<TeamMember[]>([]);
  const [teamLoading, setTeamLoading] = useState(runtime.USE_REST_API);
  const [teamError, setTeamError] = useState(false);
  const team = runtime.USE_REST_API ? apiTeam : localTeam;
  const { data: opportunities = [] } = useOpportunityOptions({ enabled: can("sales", "view") });
  const [creatingDealFor, setCreatingDealFor] = useState<string | null>(null);
  const activeModules = useEffectiveModuleActiveMap();
  const startConversation = useWhatsappStore((s) => s.startConversation);
  const sendMessage = useWhatsappStore((s) => s.sendMessage);
  const preferredWhatsAppProvider = useWhatsAppChannelPreferenceStore((s) => s.provider);

  const [view, setView] = useState<"day" | "week" | "month">("day");
  const [editing, setEditing] = useState<Appointment | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [fOwner, setFOwner] = useState<string>("all");
  const [fStatus, setFStatus] = useState<string>("all");
  const [fType, setFType] = useState<string>("all");
  const [fOrigin, setFOrigin] = useState<string>("all");

  useEffect(() => {
    if (!runtime.USE_REST_API) return;
    let active = true;
    setTeamLoading(true);
    setTeamError(false);
    TeamApiClient.list()
      .then((members) => {
        if (active) setApiTeam(members.filter((member) => member.status === "Ativo"));
      })
      .catch(() => {
        if (active) setTeamError(true);
      })
      .finally(() => {
        if (active) setTeamLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const today = useMemo(() => new Date(), []);
  const holidaysQ = useHolidays(today.getFullYear());
  const holidays = useMemo(() => holidaysQ.data ?? [], [holidaysQ.data]);
  const todayHoliday = isHoliday(today, holidays);
  const upcomingHolidays = useMemo(() => {
    const t = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    return holidays
      .filter((h) => new Date(h.date + "T12:00:00").getTime() >= t)
      .slice(0, 5);
  }, [holidays, today]);

  const crmActive = activeModules.crm === true;
  const inboxActive = activeModules.inbox === true || activeModules.whatsapp === true;

  const scoped = useMemo(() => {
    return items.filter((a) => {
      const d = new Date(a.startAt);
      if (view === "day" && !sameDay(d, today)) return false;
      if (view === "week" && !sameWeek(d, today)) return false;
      if (view === "month" && !sameMonth(d, today)) return false;
      if (fOwner !== "all" && a.professional !== fOwner) return false;
      if (fStatus !== "all" && a.status !== fStatus) return false;
      if (fType !== "all" && (a.type ?? "outro") !== fType) return false;
      if (fOrigin !== "all" && (a.origin ?? "manual") !== fOrigin) return false;
      return true;
    }).sort((a, b) => a.startAt.localeCompare(b.startAt));
  }, [items, view, today, fOwner, fStatus, fType, fOrigin]);

  const openNew = () => {
    const now = new Date();
    now.setHours(now.getHours() + 1, 0, 0, 0);
    setEditing({
      id: "",
      title: "",
      professional: team[0]?.name ?? "",
      professionalId: team[0]?.id ?? "",
      startAt: now.toISOString(),
      durationMin: 30,
      status: "agendado",
      type: "reuniao",
      origin: "manual",
    });
    setIsNew(true);
  };

  // F1-G3: o compromisso aberto pelo menu "Novo" (ou pela busca) usa o rascunho único da F1-H1:
  // `editing` é o ponto de partida; o que a pessoa digita mora no rascunho (por empresa e usuário).
  const draft = useDraftForm<Appointment | null>({
    formKey: isNew ? "agenda:novo" : `agenda:editar:${editing?.id ?? ""}`,
    initial: editing,
    active: Boolean(editing),
  });
  const { values: form, setValues: setFormValues } = draft;
  const setForm = (next: Appointment) => setFormValues(next);
  const closeForm = () => draft.requestClose(() => { setEditing(null); setIsNew(false); });

  // F1-G3: a paleta abre o compromisso achado (`?registro=`); o menu "Novo" pede `?novo=1`.
  useRecordFromUrl({
    records: items,
    ready: !isLoading,
    onOpen: (appointment) => { setEditing(appointment); setIsNew(false); },
    onCreate: () => openNew(),
    createResource: "calendar",
  });

  const save = async () => {
    if (!form) return;
    if (!form.title.trim() || !form.professional.trim() || !form.professionalId) {
      toast.error("Preencha título e profissional");
      return;
    }
    const payload = calendarWritePayload(form);
    try {
      if (isNew) {
        await createAsync(payload);
        toast.success("Agendamento criado");
      } else {
        await updateAsync(form.id, payload);
        toast.success("Agendamento atualizado");
      }
      draft.clearOnSave();
      setEditing(null);
      setIsNew(false);
    } catch {
      // O hook já apresenta a mensagem segura retornada pela API e mantém o formulário aberto.
    }
  };

  const sendWhatsApp = async (a: Appointment) => {
    if (!inboxActive) {
      toast.error("Ative o módulo Inbox/WhatsApp para enviar confirmações");
      return;
    }
    const client = contacts.find((c) => c.id === a.clientId);
    if (!client?.phone) {
      toast.error("Contato sem telefone cadastrado para WhatsApp");
      return;
    }
    const conversationId = preferredWhatsAppProvider
      ? await startConversation(client.phone, client.name, preferredWhatsAppProvider)
      : await startConversation(client.phone, client.name);
    if (!conversationId) {
      toast.error("Não foi possível abrir a conversa WhatsApp.");
      return;
    }
    const sent = await sendMessage(
      conversationId,
      `Confirmando seu agendamento: ${a.title} em ${new Date(a.startAt).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}.`,
    );
    if (!sent) {
      toast.error("Confirmação não foi enviada pelo WhatsApp.");
      return;
    }
    if (sent === "queued") {
      toast.info("Confirmação enfileirada para envio", {
        description: "O agendamento só será confirmado depois que o provedor aceitar a mensagem.",
      });
      return;
    }
    if (sent === "failed") {
      toast.error("O provedor recusou a confirmação do agendamento.");
      return;
    }
    update(a.id, { status: "confirmado" });
    toast.success(sent === "sent" ? "Confirmação aceita pelo provedor." : "Confirmação entregue pelo WhatsApp.");
  };

  const makeTask = (a: Appointment) => {
    createTask.mutate({
      title: `Preparar: ${a.title}`,
      owner: a.professional,
      priority: "Média",
      status: "Pendente",
      dueAt: a.startAt,
      clientId: a.clientId,
    });
    toast.success("Tarefa criada");
  };

  const makeDeal = (a: Appointment) => {
    if (!crmActive) {
      toast.error("Ative o módulo CRM para criar oportunidades");
      return;
    }
    if (creatingDealFor) return;
    const client = contacts.find((c) => c.id === a.clientId);
    // Uma chave por agendamento: repetir o clique não cria uma segunda oportunidade (C7 idempotente).
    setCreatingDealFor(a.id);
    createOpportunity(
      {
        title: a.title,
        ...(a.clientId ? { partyId: a.clientId } : {}),
        ...(client ? { contactName: client.name } : {}),
        notes: "Criada pela Agenda.",
      },
      `agenda:${a.id}:oportunidade`,
    )
      .then((opportunity) => {
        update(a.id, { dealId: opportunity.id });
        toast.success("Oportunidade criada no funil e vinculada");
      })
      .catch((error: unknown) => toast.error(ApiError.from(error).message || "Não foi possível criar a oportunidade."))
      .finally(() => setCreatingDealFor(null));
  };

  const owners = useMemo(
    () => Array.from(new Set([...team.map((t) => t.name), ...items.map((i) => i.professional)])),
    [team, items],
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Agenda"
        description="Compromissos da equipe, ligados aos clientes, vendas, atendimento e tarefas."
        actions={canCreate ? (
          <Button onClick={openNew}>
            <Plus className="mr-1 h-4 w-4" /> Novo agendamento
          </Button>
        ) : undefined}
      />

      {/* F1-B7: a agenda é a ferramenta — vazia, avisa e continua na tela para o primeiro agendamento. */}
      <ScreenBody
        query={appointmentsQuery}
        loadingTitle="Carregando a agenda…"
        isEmpty={(data) => Array.isArray(data) && data.length === 0}
        keepContentWhenEmpty
        empty={{
          title: "Nenhum agendamento ainda",
          description: "Marque o primeiro compromisso da equipe com um cliente.",
          action: canCreate ? { label: "Novo agendamento", onClick: openNew } : undefined,
        }}
      >

      {(todayHoliday || upcomingHolidays.length > 0) && (
        <Card className="border-amber-200 bg-amber-50/50">
          <CardContent className="flex flex-wrap items-center gap-3 py-3 text-xs">
            <Badge className="bg-amber-100 text-amber-800">Feriados nacionais</Badge>
            {todayHoliday && (
              <span className="font-medium text-amber-900">
                Hoje é feriado: {todayHoliday.name}
              </span>
            )}
            <div className="flex flex-wrap gap-1.5">
              {upcomingHolidays.map((h) => (
                <Badge key={h.date} variant="outline" className="border-amber-300 text-amber-900">
                  {new Date(h.date + "T12:00:00").toLocaleDateString("pt-BR", { day: "2-digit", month: "short" })} · {h.name}
                </Badge>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="grid grid-cols-2 gap-3 py-3 sm:grid-cols-4">
          <Field label="Responsável" labelClassName="text-xs" className="space-y-0">
            <Select value={fOwner} onValueChange={setFOwner}>
              <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos</SelectItem>
                {owners.map((o) => <SelectItem key={o} value={o}>{o}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Status" labelClassName="text-xs" className="space-y-0">
            <Select value={fStatus} onValueChange={setFStatus}>
              <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos</SelectItem>
                {(Object.keys(STATUS_LABEL) as AppointmentStatus[]).map((s) => (
                  <SelectItem key={s} value={s}>{STATUS_LABEL[s]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Tipo" labelClassName="text-xs" className="space-y-0">
            <Select value={fType} onValueChange={setFType}>
              <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos</SelectItem>
                {(Object.keys(TYPE_LABEL) as AppointmentType[]).map((t) => (
                  <SelectItem key={t} value={t}>{TYPE_LABEL[t]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Origem" labelClassName="text-xs" className="space-y-0">
            <Select value={fOrigin} onValueChange={setFOrigin}>
              <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas</SelectItem>
                {(Object.keys(ORIGIN_LABEL) as AppointmentOrigin[]).map((o) => (
                  <SelectItem key={o} value={o}>{ORIGIN_LABEL[o]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </CardContent>
      </Card>

      <Tabs value={view} onValueChange={(v) => setView(v as "day" | "week" | "month")}>
        <TabsList>
          <TabsTrigger value="day">Hoje</TabsTrigger>
          <TabsTrigger value="week">Semana</TabsTrigger>
          <TabsTrigger value="month">Mês</TabsTrigger>
        </TabsList>
        <TabsContent value={view} className="mt-4">
          {scoped.length === 0 ? (
            <EmptyState
              icon={CalendarDays}
              title="Nenhum agendamento no período"
              description="Ajuste os filtros ou crie um novo agendamento."
              action={canCreate ? <Button size="sm" onClick={openNew}><Plus className="mr-1 h-4 w-4" /> Novo agendamento</Button> : undefined}
            />
          ) : (
            <div className="space-y-3">
              {scoped.map((a) => {
                const client = contacts.find((c) => c.id === a.clientId);
                const product = products.find((p) => p.id === a.productId);
                const apptHoliday = isHoliday(new Date(a.startAt), holidays);
                const linkedDeal = a.dealId ? opportunities.find((d) => d.id === a.dealId) : undefined;
                return (
                  <Card key={a.id}>
                    <CardHeader className="flex flex-row items-start justify-between gap-3 pb-3">
                      <div>
                        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                          {a.title}
                          {a.type && (
                            <Badge variant="outline" className="text-[10px]">{TYPE_LABEL[a.type]}</Badge>
                          )}
                          {a.origin && a.origin !== "manual" && (
                            <Badge variant="secondary" className="text-[10px]">{ORIGIN_LABEL[a.origin]}</Badge>
                          )}
                          {apptHoliday && (
                            <Badge className="bg-amber-100 text-amber-800 text-[10px]">Feriado: {apptHoliday.name}</Badge>
                          )}
                        </CardTitle>
                        <p className="mt-1 text-sm text-muted-foreground">
                          {new Date(a.startAt).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}
                          {" · "}
                          {a.durationMin} min · {a.professional}
                        </p>
                      </div>
                      <Badge className={STATUS_COLOR[a.status]}>{STATUS_LABEL[a.status]}</Badge>
                    </CardHeader>
                    <CardContent className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-sm text-muted-foreground">
                        {client && <>Cliente: {client.name} · </>}
                        {product && <>Serviço: {product.name}</>}
                        {linkedDeal && <> · Oportunidade: {linkedDeal.title}</>}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {inboxActive && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => sendWhatsApp(a)}
                          >
                            <MessageCircle className="mr-1 h-3.5 w-3.5" /> Confirmar
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => makeTask(a)}>Criar tarefa</Button>
                        {crmActive && !a.dealId && (
                          <Button size="sm" variant="ghost" disabled={creatingDealFor === a.id} onClick={() => makeDeal(a)}>
                            <Target className="mr-1 h-3.5 w-3.5" /> Oportunidade
                          </Button>
                        )}
                        <Select value={a.status} onValueChange={(v) => update(a.id, { status: v as AppointmentStatus })}>
                          <SelectTrigger className="h-8 w-36"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {(Object.keys(STATUS_LABEL) as AppointmentStatus[]).map((s) => (
                              <SelectItem key={s} value={s}>{STATUS_LABEL[s]}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {canEdit ? <Button size="sm" variant="ghost" onClick={() => { setEditing(a); setIsNew(false); }}>Editar</Button> : null}
                        {canDelete ? (
                          <Button size="sm" variant="ghost" className="text-rose-600" onClick={() => { remove(a.id); toast.success("Removido"); }}>
                            Excluir
                          </Button>
                        ) : null}
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </TabsContent>
      </Tabs>
      </ScreenBody>

      <Dialog open={!!editing} onOpenChange={(o) => { if (!o) closeForm(); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{isNew ? "Novo agendamento" : "Editar agendamento"}</DialogTitle>
            <DialogDescription className="sr-only">Defina título, responsável, horário e vínculos do compromisso.</DialogDescription>
          </DialogHeader>
          <DraftRestoredNotice form={draft} />
          {form && (
            <div className="space-y-3">
              {!teamLoading && team.length === 0 && (
                <Alert variant="destructive">
                  <AlertTitle>{teamError ? "Não foi possível carregar a equipe" : "Cadastre um responsável primeiro"}</AlertTitle>
                  <AlertDescription className="space-y-2">
                    <p>
                      {teamError
                        ? "Atualize a página e tente novamente. Se continuar, confira a equipe da empresa."
                        : "Todo agendamento precisa de uma pessoa responsável ativa na empresa."}
                    </p>
                    <Button asChild size="sm" variant="outline">
                      <Link to="/dashboard/configuracoes?section=equipe">Abrir configurações da equipe</Link>
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
              <div>
                <Label htmlFor="calendarpage-campo-1">Título</Label>
                <Input id="calendarpage-campo-1" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label>Profissional</Label>
                  <Select
                    value={form.professionalId || (team[0]?.id ?? "")}
                    onValueChange={(v) => { const member = team.find((item) => item.id === v); if (member) setForm({ ...form, professionalId: member.id, professional: member.name }); }}
                  >
                    <SelectTrigger disabled={teamLoading || team.length === 0}>
                      <SelectValue placeholder={teamLoading ? "Carregando equipe…" : "Selecionar"} />
                    </SelectTrigger>
                    <SelectContent>
                      {team.map((m) => <SelectItem key={m.id} value={m.id}>{m.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label htmlFor="calendarpage-campo-2">Duração (min)</Label>
                  <Input id="calendarpage-campo-2"
                    type="number"
                    min={5}
                    value={form.durationMin}
                    onChange={(e) => setForm({ ...form, durationMin: Number(e.target.value) })}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label>Tipo</Label>
                  <Select
                    value={form.type ?? "reuniao"}
                    onValueChange={(v) => setForm({ ...form, type: v as AppointmentType })}
                  >
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {(Object.keys(TYPE_LABEL) as AppointmentType[]).map((t) => (
                        <SelectItem key={t} value={t}>{TYPE_LABEL[t]}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>Origem</Label>
                  <Select
                    value={form.origin ?? "manual"}
                    onValueChange={(v) => setForm({ ...form, origin: v as AppointmentOrigin })}
                  >
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {(Object.keys(ORIGIN_LABEL) as AppointmentOrigin[]).map((o) => (
                        <SelectItem key={o} value={o}>{ORIGIN_LABEL[o]}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div>
                <Label htmlFor="calendarpage-campo-3">Início</Label>
                <Input id="calendarpage-campo-3"
                  type="datetime-local"
                  value={toLocalDateTimeInput(form.startAt)}
                  onChange={(e) => setForm({ ...form, startAt: new Date(e.target.value).toISOString() })}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label>Cliente</Label>
                  <Select
                    value={form.clientId ?? "none"}
                    onValueChange={(v) => setForm({ ...form, clientId: v === "none" ? undefined : v })}
                  >
                    <SelectTrigger><SelectValue placeholder="Selecionar" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">— Nenhum —</SelectItem>
                      {contacts.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>Serviço/produto</Label>
                  <Select
                    value={form.productId ?? "none"}
                    onValueChange={(v) => setForm({ ...form, productId: v === "none" ? undefined : v })}
                  >
                    <SelectTrigger><SelectValue placeholder="Selecionar" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">— Nenhum —</SelectItem>
                      {products.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              {crmActive && (
                <div>
                  <Label>Oportunidade vinculada</Label>
                  <Select
                    value={form.dealId ?? "none"}
                    onValueChange={(v) => setForm({ ...form, dealId: v === "none" ? undefined : v })}
                  >
                    <SelectTrigger><SelectValue placeholder="Selecionar" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">— Nenhuma —</SelectItem>
                      {opportunities.map((d) => (
                        <SelectItem key={d.id} value={d.id}>{d.title} · {d.stageName}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              <div>
                <Label htmlFor="calendarpage-campo-4">Observações</Label>
                <Textarea id="calendarpage-campo-4" value={form.notes ?? ""} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={closeForm}>Cancelar</Button>
            <Button disabled={teamLoading || team.length === 0} onClick={save}>Salvar</Button>
          </DialogFooter>
        </DialogContent>
        <DraftFormGuard form={draft} />
      </Dialog>
    </div>
  );
}

function calendarWritePayload(appointment: Appointment): Omit<Appointment, "id"> {
  return {
    title: appointment.title,
    ...(appointment.clientId ? { clientId: appointment.clientId } : {}),
    ...(appointment.productId ? { productId: appointment.productId } : {}),
    ...(appointment.dealId ? { dealId: appointment.dealId } : {}),
    professional: appointment.professional,
    professionalId: appointment.professionalId,
    startAt: appointment.startAt,
    durationMin: appointment.durationMin,
    status: appointment.status,
    ...(appointment.type ? { type: appointment.type } : {}),
    ...(appointment.origin ? { origin: appointment.origin } : {}),
    ...(appointment.notes ? { notes: appointment.notes } : {}),
  };
}
