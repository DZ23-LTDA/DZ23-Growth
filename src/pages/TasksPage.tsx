import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { CheckCircle2, Circle, ListChecks, Pencil, Plus, Trash2 } from "lucide-react";
import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Checkbox } from "@/components/ui/checkbox";
import { TaskFormDialog } from "@/components/forms/TaskFormDialog";
import { useTasks, useUpdateTask, useDeleteTask, useTaskBulkActions, useAnswerHandCharge } from "@/services/hooks";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import type { Task } from "@/types/sofia";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { useAccess } from "@/features/access/useAccess";
import {
  getTaskChargeLink,
  getTaskChargeName,
  getTaskDetailLines,
  getTaskDisplayMeta,
  isSofiaTask,
  nextTaskStatus,
  type TaskStatusBucket,
} from "./tasks-page.helpers";

export function TasksPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Tarefas");
  const tasksQuery = useTasks();
  const { data: tasks = [], isLoading } = tasksQuery as unknown as { data: Task[]; isLoading: boolean };
  const { can } = useAccess();
  const canCreate = can("tasks", "create");
  const canEdit = can("tasks", "edit");
  const canDelete = can("tasks", "delete");
  const updateTask = useUpdateTask();
  const deleteTask = useDeleteTask();
  const taskBulk = useTaskBulkActions();
  const canAnswerCharge = can("contracts", "edit");
  const answerCharge = useAnswerHandCharge();
  const toggle = (t: Task) =>
    updateTask.mutate({ id: t.id, patch: { status: nextTaskStatus(t) } });

  const [statusFilter, setStatusFilter] = useState<"all" | TaskStatusBucket>("all");
  const [ownerFilter, setOwnerFilter] = useState("all");
  const [sourceFilter, setSourceFilter] = useState<"all" | "sofia" | "manual">("all");
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Task | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Task | "bulk" | null>(null);
  const [confirmCharge, setConfirmCharge] = useState<Task | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);

  // F1-G3: a paleta abre a tarefa achada (`?registro=`) e o menu "Novo" pede o formulário (`?novo=1`).
  useRecordFromUrl({
    records: tasks,
    ready: !isLoading,
    onOpen: (task) => { setEditing(task); setFormOpen(true); },
    onCreate: () => { setEditing(null); setFormOpen(true); },
    createResource: "tasks",
  });

  const owners = useMemo(() => Array.from(new Set(tasks.map((t) => getTaskDisplayMeta(t).ownerLabel))).sort(), [tasks]);
  const filtered = useMemo(
    () => tasks.filter((t) =>
      (statusFilter === "all" || getTaskDisplayMeta(t).statusBucket === statusFilter) &&
      (ownerFilter === "all" || getTaskDisplayMeta(t).ownerLabel === ownerFilter) &&
      (sourceFilter === "all" || (sourceFilter === "sofia" ? isSofiaTask(t) : !isSofiaTask(t))),
    ),
    [tasks, statusFilter, ownerFilter, sourceFilter],
  );
  const allFilteredSelected = filtered.length > 0 && filtered.every((task) => selectedIds.has(task.id));
  const selectedTasks = filtered.filter((task) => selectedIds.has(task.id));

  useEffect(() => {
    const visibleIds = new Set(filtered.map((task) => task.id));
    setSelectedIds((current) => {
      const next = new Set([...current].filter((id) => visibleIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [filtered]);

  const toggleSelection = (id: string) => setSelectedIds((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const answer = ({ contractId, competence, question }: Task, thisMonth: boolean) => {
    if (!contractId || !competence || !question) return;
    answerCharge.mutateAsync({ contractId, competence, charge: { kind: question.kind, id: question.id }, thisMonth })
      .then(() => toast.success(thisMonth ? "Este mês está cobrado. O contrato não cobra ele de novo." : "O contrato cobra este mês na próxima rotina."))
      .catch(() => undefined); // o aviso do erro já apareceu, e a lista foi lida de novo
  };

  const completeSelected = async () => {
    const pending = selectedTasks.filter((task) => !getTaskDisplayMeta(task).done);
    if (pending.length === 0) return toast.info("As tarefas selecionadas já estão concluídas");
    setBulkBusy(true);
    try {
      const result = await taskBulk.mutateAsync({ operation: "complete", ids: pending.map((task) => task.id) });
      setSelectedIds(new Set());
      toast.success(`${result.affected} tarefa(s) marcada(s) como concluída(s)`);
    } catch {
      toast.error("Não foi possível concluir todas as tarefas selecionadas");
    } finally { setBulkBusy(false); }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Tarefas"
        description="Acompanhe atividades e follow-ups."
        actions={canCreate ? (
          <Button onClick={() => { setEditing(null); setFormOpen(true); }} className="gap-2">
            <Plus className="h-4 w-4" /> Nova tarefa
          </Button>
        ) : undefined}
      />

      <ScreenBody
        query={tasksQuery}
        loadingTitle="Carregando tarefas…"
        isEmpty={(data) => Array.isArray(data) && data.length === 0}
        empty={{
          title: "Nenhuma tarefa ainda",
          description: "Crie a primeira tarefa para acompanhar atividades e follow-ups.",
          action: canCreate ? { label: "Nova tarefa", onClick: () => { setEditing(null); setFormOpen(true); } } : undefined,
        }}
      >
      <div className="sofia-surface p-4">
        <div className="mb-4 flex flex-wrap gap-2">
          <Select value={statusFilter} onValueChange={(value) => setStatusFilter(value as "all" | TaskStatusBucket)}>
            <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos os status</SelectItem>
              <SelectItem value="open">Pendente</SelectItem>
              <SelectItem value="in_progress">Em andamento</SelectItem>
              <SelectItem value="done">Concluída</SelectItem>
            </SelectContent>
          </Select>
          <Select value={ownerFilter} onValueChange={setOwnerFilter}>
            <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos responsáveis</SelectItem>
              {owners.map((o) => <SelectItem key={o} value={o}>{o}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={sourceFilter} onValueChange={(value) => setSourceFilter(value as "all" | "sofia" | "manual")}>
            <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas as origens</SelectItem>
              <SelectItem value="sofia">Sofia</SelectItem>
              <SelectItem value="manual">Manuais</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {!isLoading && filtered.length > 0 ? (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border bg-muted/20 p-2">
            <label className="flex cursor-pointer items-center gap-2 px-1 text-sm font-medium">
              <Checkbox
                aria-label="Selecionar todas as tarefas filtradas"
                checked={allFilteredSelected ? true : selectedTasks.length > 0 ? "indeterminate" : false}
                onCheckedChange={(checked) => setSelectedIds(checked === true ? new Set(filtered.map((task) => task.id)) : new Set())}
              />
              Selecionar tudo ({filtered.length})
            </label>
            {selectedTasks.length > 0 ? <>
              <Badge variant="secondary">{selectedTasks.length} selecionada(s)</Badge>
              <Button size="sm" variant="outline" disabled={bulkBusy} onClick={() => void completeSelected()}>
                <CheckCircle2 className="mr-1 h-4 w-4" /> Marcar como concluídas
              </Button>
              {canDelete ? (
                <Button size="sm" variant="destructive" disabled={bulkBusy} onClick={() => setConfirmDelete("bulk")}>
                  <Trash2 className="mr-1 h-4 w-4" /> Excluir selecionadas
                </Button>
              ) : null}
            </> : null}
          </div>
        ) : null}

        {isLoading ? (
          <div className="space-y-2 py-2">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 py-2">
                <Skeleton className="h-5 w-5 rounded-full" />
                <Skeleton className="h-4 flex-1" />
                <Skeleton className="h-5 w-16" />
                <Skeleton className="h-5 w-20" />
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-12 text-center">
            <ListChecks className="h-8 w-8 text-muted-foreground" />
            <div>
              <p className="font-medium">Nenhuma tarefa encontrada</p>
              <p className="text-sm text-muted-foreground">Crie sua primeira tarefa ou ajuste os filtros.</p>
            </div>
            {canCreate ? (
              <Button onClick={() => { setEditing(null); setFormOpen(true); }} className="gap-2">
                <Plus className="h-4 w-4" /> Nova tarefa
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="divide-y">
            {filtered.map((t) => {
              const meta = getTaskDisplayMeta(t);
              const details = getTaskDetailLines(t, companyZone);
              const chargeLink = getTaskChargeLink(t);
              return (
                // Below sm the row stacks. It used to keep the desktop grid at
                // every width, so on a 390px screen the title and description were
                // squeezed into a ~90px column between the checkbox and four
                // controls: a single task rendered as a 1,300px-tall ribbon of
                // two-word lines.
                <div key={t.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:gap-3">
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                  <label className="ux-caixa-alvo"><Checkbox className="shrink-0" aria-label={`Selecionar tarefa ${t.title}`} checked={selectedIds.has(t.id)} onCheckedChange={() => toggleSelection(t.id)} /></label>
                  <button className="grid min-h-[24px] min-w-[24px] shrink-0 place-items-center" onClick={() => toggle(t)} aria-label="Marcar como concluída">
                    {meta.done ? <CheckCircle2 className="h-5 w-5 text-emerald-600" /> : <Circle className="h-5 w-5 text-muted-foreground" />}
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className={`text-sm ${meta.done ? "text-muted-foreground line-through" : "font-medium"}`}>{t.title}</p>
                      {meta.sourceLabel ? <Badge variant={meta.sourceTone}>{meta.sourceLabel}</Badge> : null}
                    </div>
                    <div className="mt-1 space-y-0.5">
                      {details.map((line) => (
                        <p key={line} className="text-xs text-muted-foreground">{line}</p>
                      ))}
                    </div>
                    {t.description ? <p className="mt-1 text-xs text-muted-foreground">{t.description}</p> : null}
                    {chargeLink ? <Link to={chargeLink.to} className="mt-1 inline-block min-h-[24px] text-xs font-medium text-primary underline-offset-4 hover:underline">{chargeLink.label}</Link> : null}
                    {t.question && canAnswerCharge ? (
                      <div className="mt-2 flex flex-wrap gap-2">
                        <Button size="sm" variant="outline" disabled={answerCharge.isPending} onClick={() => setConfirmCharge(t)}>É a cobrança deste mês</Button>
                        <Button size="sm" variant="outline" disabled={answerCharge.isPending} onClick={() => answer(t, false)}>É outra coisa, cobrar</Button>
                      </div>
                    ) : null}
                    {t.customerSummary ? <p className="mt-1 text-xs text-muted-foreground">Cliente: {t.customerSummary}</p> : null}
                    {t.sofiaSummary ? <p className="mt-1 text-xs text-muted-foreground">Sofia: {t.sofiaSummary}</p> : null}
                    {t.summary ? <p className="mt-1 text-xs text-muted-foreground">Resumo: {t.summary}</p> : null}
                  </div>
                  </div>
                  {/* Full width and wrapping on phones; inline on wider screens. */}
                  <div className="flex flex-wrap items-center gap-2 pl-9 sm:pl-0">
                    <Badge variant="outline">{meta.priorityLabel}</Badge>
                    <Badge variant="secondary">{meta.statusLabel}</Badge>
                    {canEdit ? (
                      <Button size="icon" variant="ghost" aria-label="Editar tarefa" onClick={() => { setEditing(t); setFormOpen(true); }}>
                        <Pencil className="h-4 w-4" />
                      </Button>
                    ) : null}
                    {canDelete ? (
                      <Button size="icon" variant="ghost" aria-label="Excluir tarefa" onClick={() => setConfirmDelete(t)}>
                        <Trash2 className="h-4 w-4 text-destructive" />
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      </ScreenBody>

      <TaskFormDialog open={formOpen} onOpenChange={setFormOpen} task={editing} />

      <AlertDialog open={!!confirmDelete} onOpenChange={(o) => !o && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmDelete === "bulk" ? `Excluir ${selectedTasks.length} tarefas?` : "Excluir tarefa?"}</AlertDialogTitle>
            <AlertDialogDescription>Esta ação não pode ser desfeita.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => {
              if (confirmDelete === "bulk") {
                setBulkBusy(true);
                void taskBulk.mutateAsync({ operation: "delete", ids: selectedTasks.map((task) => task.id) })
                  .then((result) => { toast.success(`${result.affected} tarefa(s) removida(s)`); setSelectedIds(new Set()); })
                  .catch(() => toast.error("Não foi possível excluir todas as tarefas selecionadas"))
                  .finally(() => setBulkBusy(false));
              } else if (confirmDelete) {
                deleteTask.mutate(confirmDelete.id, { onSuccess: () => toast.success("Tarefa removida") });
              }
              setConfirmDelete(null);
            }}>Excluir</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!confirmCharge} onOpenChange={(o) => !o && setConfirmCharge(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>É a cobrança deste mês?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmCharge?.question ? `A ${getTaskChargeName(confirmCharge.question, companyZone)} vale como a cobrança de ${confirmCharge.competence?.split("-").reverse().join("/")}, e o contrato não cobra esse mês. Depois, só cancelando essa cobrança o mês volta a ser cobrado.` : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Voltar</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (confirmCharge) answer(confirmCharge, true); setConfirmCharge(null); }}>Confirmar</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
