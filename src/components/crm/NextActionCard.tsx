import { AlertTriangle, Calendar as CalendarIcon, Plus, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Task } from "@/types/sofia";
import type { Appointment } from "@/stores/calendarStore";
import type { PipelineDeal } from "@/types/domain";

interface Props {
  deal: PipelineDeal;
  tasks?: Task[];
  appointments?: Appointment[];
  onCreateTask?: () => void;
}

/**
 * Deriva a próxima ação real a partir de tarefas pendentes e
 * agendamentos futuros vinculados. Fallback: sugestão da Sofia
 * (deal.nextTask) ou empty-state acionável.
 */
export function NextActionCard({ deal, tasks = [], appointments = [], onCreateTask }: Props) {
  const now = Date.now();
  const openTasks = tasks
    .filter((t) => t.status !== "Concluída")
    .sort((a, b) => (a.dueAt ?? "") .localeCompare(b.dueAt ?? ""));
  const nextTask = openTasks[0];

  const nextAppt = appointments
    .filter((a) => a.status !== "cancelado" && new Date(a.startAt).getTime() >= now)
    .sort((a, b) => a.startAt.localeCompare(b.startAt))[0];

  const overdue =
    nextTask?.dueAt && new Date(nextTask.dueAt).getTime() < now;

  const hasReal = Boolean(nextTask || nextAppt);

  return (
    <div className="rounded-md border border-dashed border-border bg-muted/40 p-3">
      <p className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <Sparkles className="h-3 w-3" /> Próxima ação
      </p>

      {nextTask && (
        <div className="mt-2 space-y-0.5">
          <p className="text-sm font-medium">{nextTask.title}</p>
          <p className="text-[11px] text-muted-foreground">
            {nextTask.owner} · {nextTask.priority}
            {nextTask.dueAt && (
              <>
                {" · "}
                <span className={overdue ? "text-rose-600" : ""}>
                  {overdue && <AlertTriangle className="mr-0.5 inline h-3 w-3" />}
                  {new Date(nextTask.dueAt).toLocaleString("pt-BR")}
                </span>
              </>
            )}
          </p>
        </div>
      )}

      {nextAppt && (
        <div className="mt-2 flex items-start gap-1.5 text-sm">
          <CalendarIcon className="mt-0.5 h-3.5 w-3.5 text-muted-foreground" />
          <div>
            <p className="font-medium">{nextAppt.title}</p>
            <p className="text-[11px] text-muted-foreground">
              {new Date(nextAppt.startAt).toLocaleString("pt-BR")} · {nextAppt.professional}
            </p>
          </div>
        </div>
      )}

      {!hasReal && (
        <>
          <p className="mt-2 text-sm">
            {deal.nextTask ?? "Nenhuma ação agendada."}
          </p>
          {onCreateTask && (
            <Button size="sm" variant="outline" className="mt-2" onClick={onCreateTask}>
              <Plus className="mr-1 h-3.5 w-3.5" /> Agendar próxima ação
            </Button>
          )}
        </>
      )}
    </div>
  );
}
