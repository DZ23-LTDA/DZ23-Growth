import type { ReactNode } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import type { OrderStatus, PurchaseErrorInfo, QuotationStatus } from "./api";
import { ORDER_STATUS_LABEL, QUOTATION_STATUS_LABEL } from "./labels";

type Tone = "neutral" | "info" | "success" | "warning" | "danger";

const TONE_CLASS: Record<Tone, string> = {
  neutral: "border-border bg-muted text-foreground",
  info: "border-info/40 bg-info/10 text-foreground",
  success: "border-success/40 bg-success/10 text-foreground",
  warning: "border-warning/40 bg-warning/10 text-foreground",
  danger: "border-danger/40 bg-danger/10 text-foreground",
};

/** Selo de situação: o texto sempre diz a situação (a cor só reforça). */
export function StatusBadge({ label, tone = "neutral" }: { label: string; tone?: Tone }) {
  return <Badge variant="outline" className={cn("whitespace-nowrap", TONE_CLASS[tone])}>{label}</Badge>;
}

/** Erro de uma ação, com o que fazer em seguida. `onRetry` só quando repetir ajuda (prévia velha, rede). */
export function ActionError({ info, onRetry, retryLabel = "Tentar de novo" }: { info: PurchaseErrorInfo | null; onRetry?: () => void; retryLabel?: string }) {
  if (!info) return null;
  return (
    <Alert variant="destructive" className="space-y-2">
      <AlertDescription>
        <p>{info.message}</p>
        {onRetry ? (
          <button type="button" onClick={onRetry} className="mt-2 text-sm font-medium underline underline-offset-2">{retryLabel}</button>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

/**
 * Paginador das listas de Compras (P-d): a página vem do servidor (`limit`/`offset`) e o total também; a tela só troca de
 * página. Some quando cabe tudo numa página. Mesmo desenho do paginador do Estoque (F2).
 */
export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  if (pages <= 1) return null;
  return (
    <nav aria-label="Páginas" className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>Anterior</Button>
      <span className="text-muted-foreground">{`Página ${page} de ${pages}`}</span>
      <Button type="button" variant="outline" size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>Próxima</Button>
    </nav>
  );
}

/** Rótulo e valor do detalhe (lista de definição: fica legível no leitor de tela). */
export function DetailRow({ label, children, strong = false }: { label: string; children: ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn("text-right", strong && "font-semibold")}>{children}</dd>
    </div>
  );
}

/** Selo "estimado": valor derivado do custo médio, recalculado na confirmação (ADR-0007 §2.10). */
export function EstimatedTag() {
  return <span className="ml-1 rounded border border-warning/40 bg-warning/10 px-1 text-xs font-medium text-foreground">estimado</span>;
}

const ORDER_TONE: Record<OrderStatus, Tone> = {
  rascunho: "neutral",
  aguardando_aprovacao: "warning",
  aprovado: "info",
  parcialmente_recebido: "info",
  recebido: "success",
  cancelado: "danger",
};

export function OrderStatusBadge({ status }: { status: OrderStatus }) {
  return <StatusBadge label={ORDER_STATUS_LABEL[status]} tone={ORDER_TONE[status]} />;
}

const QUOTATION_TONE: Record<QuotationStatus, Tone> = { aberta: "info", concluida: "success", cancelada: "danger" };

export function QuotationStatusBadge({ status }: { status: QuotationStatus }) {
  return <StatusBadge label={QUOTATION_STATUS_LABEL[status]} tone={QUOTATION_TONE[status]} />;
}