import { cn } from "@/lib/utils";

import type { BatchItemStatus, BatchStatus } from "./api";
import { BATCH_STATUS_LABEL, ITEM_STATUS_LABEL } from "./format";

/** Nunca só a cor: o texto diz a situação. "Aguardando aprovação" é neutro (é a vez de alguém, não um erro). */
const BATCH_TONE: Record<BatchStatus, string> = {
  rascunho: "border-border bg-muted text-muted-foreground",
  aguardando_aprovacao: "border-warning/40 bg-warning/10 text-foreground",
  aprovado: "border-primary/40 bg-primary/10 text-foreground",
  enviado: "border-primary/40 bg-primary/10 text-foreground",
  concluido: "border-success/40 bg-success/10 text-foreground",
  parcial: "border-warning/40 bg-warning/10 text-foreground",
  recusado: "border-border bg-muted text-muted-foreground",
  cancelado: "border-border bg-muted text-muted-foreground",
  interrompido: "border-danger/40 bg-danger/10 text-foreground",
};

const ITEM_TONE: Record<BatchItemStatus, string> = {
  pendente: "border-border bg-muted text-muted-foreground",
  enviando: "border-primary/40 bg-primary/10 text-foreground",
  agendado: "border-primary/40 bg-primary/10 text-foreground",
  pago: "border-success/40 bg-success/10 text-foreground",
  falhou: "border-danger/40 bg-danger/10 text-foreground",
  cancelado: "border-border bg-muted text-muted-foreground",
  verificar: "border-warning/40 bg-warning/10 text-foreground",
};

const BASE = "inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium";

export function BatchStatusBadge({ status, className }: { status: BatchStatus; className?: string }) {
  return <span data-testid="batch-status" className={cn(BASE, BATCH_TONE[status], className)}>{BATCH_STATUS_LABEL[status]}</span>;
}

export function ItemStatusBadge({ status, className }: { status: BatchItemStatus; className?: string }) {
  return <span className={cn(BASE, ITEM_TONE[status], className)}>{ITEM_STATUS_LABEL[status]}</span>;
}
