import type { ServiceOrderStatus } from "./api";
import { STATUS_LABELS } from "./labels";

const TONE: Record<ServiceOrderStatus, string> = {
  aberta: "bg-muted text-foreground",
  agendada: "bg-info/10 text-info",
  em_execucao: "bg-info/10 text-info",
  aguardando_aceite: "bg-warning/10 text-warning",
  concluida: "bg-success/10 text-success",
  faturada: "bg-success/10 text-success",
  cancelada: "bg-danger/10 text-danger",
};

/** Estado da OS em texto (nunca só cor) com o tom do estado. */
export function StatusBadge({ status }: { status: ServiceOrderStatus }) {
  return <span data-status={status} className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ${TONE[status]}`}>{STATUS_LABELS[status]}</span>;
}
