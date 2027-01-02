import { formatDayOrInstant, type InstantZone } from "@/lib/instante";
import { formatCents } from "@/features/banking/format";
import type { Task } from "@/types/sofia";

export type TaskStatusBucket = "open" | "in_progress" | "done";

export interface TaskDisplayMeta {
  statusBucket: TaskStatusBucket;
  statusLabel: string;
  priorityLabel: string;
  ownerLabel: string;
  sourceLabel?: string;
  sourceTone: "default" | "secondary" | "outline";
  done: boolean;
}

export function getTaskDisplayMeta(task: Task): TaskDisplayMeta {
  const statusBucket = getStatusBucket(task.status);

  return {
    statusBucket,
    statusLabel: statusLabel(statusBucket),
    priorityLabel: priorityLabel(task.priority),
    ownerLabel: task.owner || task.createdByAgent || "Sem responsavel",
    sourceLabel: sourceLabel(task),
    sourceTone: task.source === "sofia" ? "default" : "outline",
    done: statusBucket === "done",
  };
}

export function nextTaskStatus(task: Task): Task["status"] {
  return getStatusBucket(task.status) === "done" ? "Pendente" : "Concluída";
}

export function getTaskDetailLines(task: Task, zone: InstantZone): string[] {
  const lines: string[] = [];
  const owner = task.owner || task.createdByAgent;

  lines.push(`${task.dueAt ? formatDayOrInstant(task.dueAt, zone, "completo") : "Sem prazo"} · ${owner || "Sem responsavel"}`);

  if (task.contactName || task.contactWaId) {
    const number = task.contactWaId?.startsWith("anterior:") ? "número que mudou de dono" : task.contactWaId;
    lines.push(`Contato: ${task.contactName ?? number}`);
  }

  if (task.nextAction) {
    lines.push(`Proxima acao: ${humanize(task.nextAction)}`);
  }

  if (task.reason) {
    lines.push(`Motivo: ${humanize(task.reason)}`);
  }

  return lines;
}

/** Para onde leva a cobrança que resolveu a tarefa, ou a que ela pergunta se é a do mês. */
export function getTaskChargeLink({ charge, question }: Task): { label: string; to: string } | null {
  const target = charge ?? question;
  if (!target?.id) return null;
  const id = encodeURIComponent(target.id);
  const verb = charge ? "Abrir" : "Ver";
  return target.kind === "titulo"
    ? { label: `${verb} a conta a receber`, to: `/dashboard/financeiro?aba=receber&registro=${id}` }
    : { label: `${verb} a venda${!charge && question?.number ? ` nº ${question.number}` : ""}`, to: `/dashboard/vendas?documento=${id}` };
}

/** "venda nº 77 de R$ 1.500,00, de 08/03/2027": a cobrança da pergunta, na confirmação. */
export function getTaskChargeName({ kind, number, amountCents, date }: NonNullable<Task["question"]>, zone: InstantZone): string {
  const name = kind === "titulo" ? "conta a receber" : `venda${number ? ` nº ${number}` : ""}`;
  return `${name}${amountCents === undefined ? "" : ` de ${formatCents(amountCents)}`}${date ? `, de ${formatDayOrInstant(date, zone, "data")}` : ""}`;
}

export function isSofiaTask(task: Task): boolean {
  return task.source === "sofia" || task.createdByAgent === "sofia" || task.type?.startsWith("sofia_") === true;
}

function getStatusBucket(status: string): TaskStatusBucket {
  const value = normalize(status);
  if (["concluida", "done", "closed", "completed"].includes(value)) return "done";
  if (["em andamento", "in_progress", "progress"].includes(value)) return "in_progress";
  return "open";
}

function statusLabel(status: TaskStatusBucket): string {
  if (status === "done") return "Concluída";
  if (status === "in_progress") return "Em andamento";
  return "Pendente";
}

function priorityLabel(priority: string): string {
  const value = normalize(priority);
  if (["alta", "high", "urgent"].includes(value)) return "Alta";
  if (["baixa", "low"].includes(value)) return "Baixa";
  return "Média";
}

function sourceLabel(task: Task): string | undefined {
  if (!isSofiaTask(task)) return undefined;
  if (task.type === "sofia_human_handoff") return "Sofia · humano";
  if (task.type === "sofia_sales_follow_up") return "Sofia · comercial";
  return "Sofia";
}

function humanize(value: string): string {
  return value.replace(/[_-]+/g, " ");
}

function normalize(value: string | undefined): string {
  return (value ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}
