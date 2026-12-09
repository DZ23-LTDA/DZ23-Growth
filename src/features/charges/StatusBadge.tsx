import { cn } from "@/lib/utils";

import type { ChargeStatus } from "./api";
import { STATUS_LABEL } from "./format";

/**
 * Tom por situação. Nunca só a cor: o texto diz a situação. "Encerrada" e "Aguardando confirmação do banco"
 * são neutros (não são erro): a primeira é uma tentativa sem resposta já resolvida; a segunda ainda vai se resolver.
 */
const TONE: Record<ChargeStatus, string> = {
  ativa: "border-primary/40 bg-primary/10 text-foreground",
  paga: "border-success/40 bg-success/10 text-foreground",
  criando: "border-border bg-muted text-foreground",
  encerrada: "border-border bg-muted text-muted-foreground",
  cancelada: "border-border bg-muted text-muted-foreground",
  expirada: "border-warning/40 bg-warning/10 text-foreground",
  falhou: "border-danger/40 bg-danger/10 text-foreground",
};

export function StatusBadge({ status, className }: { status: ChargeStatus; className?: string }) {
  return <span className={cn("inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium", TONE[status], className)}>{STATUS_LABEL[status]}</span>;
}
