import type { DealEvent } from "@/types/domain";
import type { Task } from "@/types/sofia";
import type { Appointment } from "@/stores/calendarStore";
import {
  Calendar as CalendarIcon,
  CheckSquare,
  CircleDot,
  MoveRight,
  Pencil,
  Trophy,
  XCircle,
  StickyNote,
} from "lucide-react";

function formatRelative(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diff = Date.now() - d.getTime();
  const abs = Math.abs(diff);
  const min = 60_000, hr = 3_600_000, day = 86_400_000;
  const past = diff >= 0;
  const rel = (n: number, unit: string) =>
    past ? `há ${n} ${unit}` : `em ${n} ${unit}`;
  if (abs < hr) return rel(Math.max(1, Math.round(abs / min)), "min");
  if (abs < day) return rel(Math.round(abs / hr), "h");
  if (abs < 30 * day) return rel(Math.round(abs / day), "dias");
  return d.toLocaleDateString("pt-BR");
}


interface TimelineEntry {
  id: string;
  at: string;
  icon: React.ReactNode;
  title: string;
  detail?: string;
}

interface Props {
  events?: DealEvent[];
  tasks?: Task[];
  appointments?: Appointment[];
}

function iconFor(type: DealEvent["type"]) {
  switch (type) {
    case "created":
      return <CircleDot className="h-3.5 w-3.5" />;
    case "moved":
      return <MoveRight className="h-3.5 w-3.5" />;
    case "won":
      return <Trophy className="h-3.5 w-3.5 text-emerald-600" />;
    case "lost":
      return <XCircle className="h-3.5 w-3.5 text-rose-600" />;
    case "checklist":
      return <CheckSquare className="h-3.5 w-3.5" />;
    case "note":
      return <StickyNote className="h-3.5 w-3.5" />;
    default:
      return <Pencil className="h-3.5 w-3.5" />;
  }
}

export function DealTimeline({ events = [], tasks = [], appointments = [] }: Props) {
  const entries: TimelineEntry[] = [];

  for (const e of events) {
    entries.push({
      id: `e-${e.id}`,
      at: e.at,
      icon: iconFor(e.type),
      title: e.message,
      detail: e.type,
    });
  }
  for (const t of tasks) {
    if (t.dueAt) {
      entries.push({
        id: `t-${t.id}`,
        at: t.dueAt,
        icon: <CheckSquare className="h-3.5 w-3.5" />,
        title: `Tarefa: ${t.title}`,
        detail: `${t.status} · ${t.priority}`,
      });
    }
  }
  for (const a of appointments) {
    entries.push({
      id: `a-${a.id}`,
      at: a.startAt,
      icon: <CalendarIcon className="h-3.5 w-3.5" />,
      title: `Agenda: ${a.title}`,
      detail: a.professional ?? a.notes,
    });
  }


  entries.sort((a, b) => (a.at < b.at ? 1 : -1));

  if (entries.length === 0) {
    return (
      <div className="rounded-md border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">
        Sem eventos ainda. Movimentações, tarefas e edições aparecem aqui.
      </div>
    );
  }

  return (
    <ol className="relative space-y-3 border-l border-border pl-4">
      {entries.slice(0, 30).map((e) => (
        <li key={e.id} className="relative">
          <span className="absolute -left-[22px] top-0.5 flex h-4 w-4 items-center justify-center rounded-full border border-border bg-background text-muted-foreground">
            {e.icon}
          </span>
          <p className="text-sm">{e.title}</p>
          <p className="text-[11px] text-muted-foreground">
            {formatRelative(e.at)}
            {e.detail ? ` · ${e.detail}` : ""}
          </p>
        </li>
      ))}
    </ol>
  );
}
