import { ScreenState } from "@/components/ds/ScreenState";

import { purchaseErrorInfo } from "./api";
import { EVENT_LABEL } from "./labels";
import { useOrderTimeline } from "./hooks";

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" }).format(date);
}

/** Linha do tempo do pedido (eventos só de inserção, na ordem estável do servidor). */
export function PurchaseTimeline({ orderId }: { orderId: string }) {
  const query = useOrderTimeline(orderId);

  if (query.isPending) return <ScreenState kind="loading" headingLevel="h2" title="Carregando o histórico…" />;
  if (query.isError) {
    const info = purchaseErrorInfo(query.error);
    return info.forbidden
      ? <ScreenState kind="forbidden" headingLevel="h2" title="Sem permissão para ver o histórico" />
      : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o histórico" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  }
  if (query.data.length === 0) return <p className="text-sm text-muted-foreground">Nada registrado neste pedido ainda.</p>;

  return (
    <ol aria-label="Histórico do pedido" className="space-y-2 border-l border-border pl-4">
      {query.data.map((event) => {
        const reason = typeof event.details.reason === "string" ? event.details.reason : null;
        return (
          <li key={event.id} className="text-sm">
            <p className="font-medium">{EVENT_LABEL[event.kind]}</p>
            <p className="text-xs text-muted-foreground">{formatWhen(event.occurredAt)}</p>
            {reason ? <p className="text-xs text-muted-foreground">Motivo: {reason}</p> : null}
          </li>
        );
      })}
    </ol>
  );
}
