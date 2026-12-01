import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  type DragEndEvent,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import { Calendar, MessageCircle, Pencil, Phone, Search, Sparkles, Trash2, Trophy, User, XCircle } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import {
  Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { OpportunityFormDialog } from "@/components/forms/OpportunityFormDialog";
import { TaskFormDialog } from "@/components/forms/TaskFormDialog";
import { cn } from "@/lib/utils";
import {
  useDeals,
  useMoveDeal,
  useUpdateDeal,
  useDeleteDeal,
  useMarkDealWon,
  useMarkDealLost,
} from "@/services/hooks/usePipeline";
import { useTasks, useCalendar } from "@/services/hooks";
import { useContacts } from "@/services/hooks/useContacts";
import { useProducts } from "@/services/hooks/useProducts";
import type { DealPriority, PipelineColumn, PipelineDeal } from "@/types/domain";
import type { Appointment } from "@/stores/calendarStore";
import { LeadScoreBadge } from "@/components/crm/LeadScoreBadge";
import { DealTimeline } from "@/components/crm/DealTimeline";
import { DealChecklist } from "@/components/crm/DealChecklist";
import { DealTagsEditor } from "@/components/crm/DealTagsEditor";
import { DealCustomFields } from "@/components/crm/DealCustomFields";
import { NextActionCard } from "@/components/crm/NextActionCard";


function formatCurrency(value: number) {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(value);
}

const priorityStyles: Record<DealPriority, string> = {
  Alta: "bg-rose-50 text-rose-700 border-rose-200",
  Média: "bg-amber-50 text-amber-700 border-amber-200",
  Baixa: "bg-slate-50 text-slate-600 border-slate-200",
};

function DealCard({
  deal,
  tasks,
  onOpen,
}: {
  deal: PipelineDeal;
  tasks: import("@/types/sofia").Task[];
  onOpen: (d: PipelineDeal) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: deal.id });
  const style = { transform: CSS.Translate.toString(transform) };
  return (
    <article ref={setNodeRef} style={style}
      className={cn("rounded-md border border-border bg-card p-3 shadow-sm transition-all hover:border-foreground/15 hover:shadow",
        isDragging && "z-50 rotate-1 opacity-90 shadow-lg")}>
      <div {...listeners} {...attributes}
        onClick={(e) => { if (isDragging) return; e.stopPropagation(); onOpen(deal); }}
        className="cursor-pointer active:cursor-grabbing">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold">{deal.contact}</h3>
            <p className="truncate text-xs text-muted-foreground">{deal.company}</p>
          </div>
          <span className={cn("rounded-full border px-1.5 py-0.5 text-[10px] font-medium", priorityStyles[deal.priority])}>
            {deal.priority}
          </span>
        </div>
        <div className="mt-2 flex items-center gap-3 text-xs text-muted-foreground">
          <span className="flex items-center gap-1"><Phone className="h-3 w-3" /> {deal.phone.replace("+55 ", "")}</span>
          {deal.hasWhatsapp && (
            <span className="flex items-center gap-1 text-emerald-600">
              <MessageCircle className="h-3 w-3" /> WhatsApp
            </span>
          )}
        </div>
        <div className="mt-2 flex items-center justify-between text-xs">
          <span className="text-muted-foreground">Origem: {deal.source}</span>
          <span className="font-semibold">{formatCurrency(deal.value)}</span>
        </div>
        <div className="mt-2 flex items-center gap-1.5">
          <LeadScoreBadge deal={deal} tasks={tasks} compact />
          {(deal.tags ?? []).slice(0, 3).map((t) => (
            <span key={t} className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {t}
            </span>
          ))}
          {(deal.tags?.length ?? 0) > 3 && (
            <span className="text-[10px] text-muted-foreground">+{(deal.tags!.length - 3)}</span>
          )}
        </div>
        <div className="mt-2 border-t border-border pt-2 text-[11px] text-muted-foreground">
          <div className="flex items-center justify-between">
            <span>Última: {deal.lastInteraction}</span>
            <span className="flex items-center gap-1"><User className="h-3 w-3" /> {deal.owner.split(" ")[0]}</span>
          </div>
          {deal.nextTask && (
            <div className="mt-1 flex items-center gap-1 text-foreground/80">
              <Calendar className="h-3 w-3" /> {deal.nextTask}
            </div>
          )}
        </div>
      </div>
    </article>
  );
}


function Column({
  column,
  allTasks,
  onOpen,
}: {
  column: PipelineColumn;
  allTasks: import("@/types/sofia").Task[];
  onOpen: (d: PipelineDeal) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: column.id });
  const total = useMemo(() => column.deals.reduce((s, d) => s + d.value, 0), [column.deals]);
  return (
    <section ref={setNodeRef}
      className={cn("flex min-h-[560px] min-w-0 flex-col rounded-md border-t-2 bg-muted/40 p-2 transition-colors",
        column.accent, isOver && "bg-primary/5")}>
      <div className="mb-2 flex items-center justify-between gap-2 px-1 py-1">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold">{column.title}</h2>
          <p className="text-[11px] text-muted-foreground">{formatCurrency(total)}</p>
        </div>
        <Badge variant="secondary" className="rounded-full">{column.deals.length}</Badge>
      </div>
      <div className="flex flex-col gap-2">
        {column.deals.length === 0 ? (
          <div className="rounded-md border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">
            Arraste cards para cá
          </div>
        ) : column.deals.map((d) => (
          <DealCard
            key={d.id}
            deal={d}
            tasks={allTasks.filter((t) => t.dealId === d.id)}
            onOpen={onOpen}
          />
        ))}
      </div>
    </section>
  );
}


interface KanbanBoardProps {
  /** Oportunidade que a tela pediu para abrir (achada na paleta, F1-G2). */
  focusDeal?: PipelineDeal | null;
}

export function KanbanBoard({ focusDeal = null }: KanbanBoardProps = {}) {
  const { data: columns = [], isLoading } = useDeals();
  const moveDealM = useMoveDeal();
  const updateDealM = useUpdateDeal();
  const deleteDealM = useDeleteDeal();
  const markWonM = useMarkDealWon();
  const markLostM = useMarkDealLost();
  const { data: tasks = [] } = useTasks() as { data: import("@/types/sofia").Task[] | undefined };
  const { data: clients = [] } = useContacts();
  const { data: products = [] } = useProducts();
  const { data: appointments = [] } = useCalendar() as { data: Appointment[] | undefined };

  const [active, setActive] = useState<PipelineDeal | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [taskOpen, setTaskOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [search, setSearch] = useState("");
  const [priority, setPriority] = useState<"all" | DealPriority>("all");
  const [owner, setOwner] = useState("all");
  // Pedido novo da tela abre o painel uma vez (ajuste na renderização, sem efeito).
  const [openedFocus, setOpenedFocus] = useState<PipelineDeal | null>(null);
  if (focusDeal && focusDeal !== openedFocus) {
    setOpenedFocus(focusDeal);
    setActive(focusDeal);
    setSheetOpen(true);
  }
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor),
  );

  const linkedClient = active?.clientId ? clients.find((c) => c.id === active.clientId) : null;
  const linkedProducts = active?.productIds ? products.filter((p) => active.productIds!.includes(p.id)) : [];
  const linkedTasks = active ? tasks.filter((t) => t.dealId === active.id) : [];
  const linkedAppts = active
    ? appointments.filter((a) => active.clientId && a.clientId === active.clientId)
    : [];
  const owners = useMemo(() => Array.from(new Set(columns.flatMap((column) => column.deals.map((deal) => deal.owner)))).sort(), [columns]);
  const filteredColumns = useMemo(() => {
    const query = search.trim().toLocaleLowerCase("pt-BR");
    return columns.map((column) => ({ ...column, deals: column.deals.filter((deal) => {
      const matchesQuery = !query || [deal.contact, deal.company, deal.phone, deal.source, ...(deal.tags ?? [])].some((value) => value.toLocaleLowerCase("pt-BR").includes(query));
      return matchesQuery && (priority === "all" || deal.priority === priority) && (owner === "all" || deal.owner === owner);
    }) }));
  }, [columns, owner, priority, search]);
  const visibleDeals = filteredColumns.flatMap((column) => column.deals);
  const visibleValue = visibleDeals.reduce((total, deal) => total + deal.value, 0);
  const weightedValue = visibleDeals.reduce((total, deal) => total + (deal.value * deal.probability / 100), 0);


  function handleDragEnd(event: DragEndEvent) {
    const { active: a, over } = event;
    if (!over) return;
    moveDealM.mutate({ id: String(a.id), toColumnId: String(over.id) });
  }


  return (
    <>
      <section aria-label="Resumo e filtros do funil" className="mb-4 space-y-3 rounded-lg border bg-card p-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <PipelineMetric label="Oportunidades visíveis" value={String(visibleDeals.length)} />
          <PipelineMetric label="Valor do funil" value={formatCurrency(visibleValue)} />
          <PipelineMetric label="Valor ponderado" value={formatCurrency(weightedValue)} />
        </div>
        <div className="flex flex-col gap-2 lg:flex-row">
          <div className="relative min-w-0 flex-1"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"/><Input aria-label="Buscar oportunidades" className="pl-9" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar cliente, empresa, telefone, origem ou tag" /></div>
          <Select value={priority} onValueChange={(value) => setPriority(value as typeof priority)}><SelectTrigger aria-label="Filtrar por prioridade" className="w-full lg:w-48"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">Todas as prioridades</SelectItem><SelectItem value="Alta">Alta</SelectItem><SelectItem value="Média">Média</SelectItem><SelectItem value="Baixa">Baixa</SelectItem></SelectContent></Select>
          <Select value={owner} onValueChange={setOwner}><SelectTrigger aria-label="Filtrar por responsável" className="w-full lg:w-56"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">Todos os responsáveis</SelectItem>{owners.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}</SelectContent></Select>
        </div>
      </section>
      {isLoading ? (
        <div className="grid grid-cols-1 gap-3 pb-3 sm:grid-cols-2 xl:grid-cols-5">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="flex min-h-[560px] min-w-0 flex-col gap-2 rounded-md border-t-2 border-border bg-muted/40 p-2">
              <div className="mb-1 flex items-center justify-between px-1 py-1">
                <div className="h-4 w-24 animate-pulse rounded bg-primary/10" />
                <div className="h-5 w-8 animate-pulse rounded-full bg-primary/10" />
              </div>
              {Array.from({ length: 3 }).map((_, j) => (
                <div key={j} className="h-28 w-full animate-pulse rounded-md border border-border bg-card" />
              ))}
            </div>
          ))}
        </div>
      ) : (
      <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
        <div className="grid grid-cols-1 gap-3 pb-3 sm:grid-cols-2 xl:grid-cols-5">
          {filteredColumns.map((column) => (
            <Column key={column.id} column={column} allTasks={tasks}
              onOpen={(d) => { setActive(d); setSheetOpen(true); }} />
          ))}

        </div>
      </DndContext>
      )}

      <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-md">
          {active && (
            <>
              <SheetHeader>
                <SheetTitle>{active.contact}</SheetTitle>
                <SheetDescription>{active.company}</SheetDescription>
              </SheetHeader>

              <div className="mt-3 flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => setEditOpen(true)}>
                  <Pencil className="mr-1 h-3.5 w-3.5" /> Editar
                </Button>
                <Button size="sm" variant="outline" onClick={() => setTaskOpen(true)}>
                  <Calendar className="mr-1 h-3.5 w-3.5" /> Nova tarefa
                </Button>
                <Button size="sm" variant="outline" className="text-emerald-700"
                  onClick={() => { updateDealM.mutate({ id: active.id, patch: { probability: 100 } }); markWonM.mutate(active.id, { onSuccess: () => toast.success("Marcada como ganho") }); setSheetOpen(false); }}>
                  <Trophy className="mr-1 h-3.5 w-3.5" /> Ganho
                </Button>
                <Button size="sm" variant="outline" className="text-rose-700"
                  onClick={() => { updateDealM.mutate({ id: active.id, patch: { probability: 0 } }); markLostM.mutate(active.id, { onSuccess: () => toast.success("Marcada como perdido") }); setSheetOpen(false); }}>
                  <XCircle className="mr-1 h-3.5 w-3.5" /> Perdido
                </Button>
                <Button size="sm" variant="outline" className="text-destructive" onClick={() => setConfirmDelete(true)}>
                  <Trash2 className="mr-1 h-3.5 w-3.5" /> Excluir
                </Button>
              </div>

              <Tabs defaultValue="resumo" className="mt-4">
                <TabsList className="grid w-full grid-cols-4">
                  <TabsTrigger value="resumo">Resumo</TabsTrigger>
                  <TabsTrigger value="atividade">Atividade</TabsTrigger>
                  <TabsTrigger value="tarefas">Tarefas</TabsTrigger>
                  <TabsTrigger value="dados">Dados</TabsTrigger>
                </TabsList>
                <TabsContent value="resumo" className="mt-4 space-y-3 text-sm">
                  <div className="flex items-center justify-between">
                    <LeadScoreBadge deal={active} tasks={linkedTasks} />
                    <span className="text-xs text-muted-foreground">Prob. {active.probability}%</span>
                  </div>
                  <Row label="Valor" value={formatCurrency(active.value)} />
                  <Row label="Prioridade" value={active.priority} />
                  <Row label="Responsável" value={active.owner} />
                  <Row label="Origem" value={active.source} />
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">Etiquetas</p>
                    <div className="mt-1">
                      <DealTagsEditor dealId={active.id} tags={active.tags} />
                    </div>
                  </div>
                  <NextActionCard
                    deal={active}
                    tasks={linkedTasks}
                    appointments={linkedAppts}
                    onCreateTask={() => setTaskOpen(true)}
                  />
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">Checklist</p>
                    <div className="mt-1">
                      <DealChecklist dealId={active.id} items={active.checklist} />
                    </div>
                  </div>
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">Observações</p>
                    <p className="mt-1">{active.notes ?? "Sem observações."}</p>
                  </div>
                </TabsContent>
                <TabsContent value="atividade" className="mt-4 space-y-3 text-sm">
                  <DealTimeline
                    events={active.events}
                    tasks={linkedTasks}
                    appointments={linkedAppts}
                  />
                </TabsContent>
                <TabsContent value="tarefas" className="mt-4 space-y-2 text-sm">
                  {linkedTasks.length === 0 ? (
                    <p className="text-muted-foreground">Nenhuma tarefa vinculada.</p>
                  ) : linkedTasks.map((t) => (
                    <div key={t.id} className="rounded-md border p-2">
                      <p className="font-medium">{t.title}</p>
                      <p className="text-xs text-muted-foreground">{t.owner} · {t.status} · {t.priority}</p>
                    </div>
                  ))}
                  <Button size="sm" variant="outline" className="w-full" onClick={() => setTaskOpen(true)}>
                    <Calendar className="mr-1 h-3.5 w-3.5" /> Nova tarefa vinculada
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="w-full"
                    disabled
                    title="Abertura de conversa exige contrato real do canal WhatsApp/Inbox."
                  >
                    <MessageCircle className="mr-1 h-4 w-4" /> Abrir conversa WhatsApp
                  </Button>
                </TabsContent>
                <TabsContent value="dados" className="mt-4 space-y-4 text-sm">
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">Contato</p>
                    <div className="mt-1 space-y-1">
                      <Row label="Telefone" value={active.phone} />
                      <Row label="WhatsApp" value={active.hasWhatsapp ? "Sim" : "Não"} />
                      {linkedClient ? (
                        <div className="rounded-md border p-3">
                          <p className="mt-1 font-medium">{linkedClient.name}</p>
                          <p className="text-xs text-muted-foreground">{linkedClient.email ?? "—"}</p>
                        </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">Nenhum contato vinculado.</p>
                      )}
                    </div>
                  </div>
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">Produtos</p>
                    <div className="mt-1 space-y-1">
                      {linkedProducts.length === 0 ? (
                        <p className="text-muted-foreground">Nenhum produto vinculado.</p>
                      ) : linkedProducts.map((p) => (
                        <div key={p.id} className="flex items-center justify-between rounded-md border p-2">
                          <div>
                            <p className="font-medium">{p.name}</p>
                            <p className="text-xs text-muted-foreground">{p.sku} · {p.category}</p>
                          </div>
                          <span className="text-sm font-semibold">
                            {new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(p.price)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">Campos personalizados</p>
                    <div className="mt-1">
                      <DealCustomFields dealId={active.id} fields={active.customFields} />
                    </div>
                  </div>
                </TabsContent>
              </Tabs>


              <OpportunityFormDialog open={editOpen} onOpenChange={setEditOpen} deal={active} />
              <TaskFormDialog
                open={taskOpen}
                onOpenChange={setTaskOpen}
                defaultDealId={active.id}
                defaultClientId={active.clientId}
              />

              <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Excluir oportunidade?</AlertDialogTitle>
                    <AlertDialogDescription>Esta ação não pode ser desfeita.</AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancelar</AlertDialogCancel>
                    <AlertDialogAction onClick={() => { deleteDealM.mutate(active.id, { onSuccess: () => toast.success("Oportunidade removida") }); setSheetOpen(false); }}>
                      Excluir
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}

function PipelineMetric({ label, value }: { label: string; value: string }) {
  return <div className="rounded-md bg-muted/50 px-3 py-2"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 font-semibold">{value}</p></div>;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border pb-2 last:border-0">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <span>{value}</span>
    </div>
  );
}
