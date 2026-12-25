import { useCompanyZone } from "@/contexts/company-zone";
import { useServiceOrderEvents } from "./hooks";
import { dateTimeBr } from "./format";
import { STATUS_LABELS } from "./labels";
import type { ServiceOrderEvent } from "./api";

const KIND_LABELS: Record<string, string> = {
  aberta: "OS aberta",
  atualizada: "OS atualizada",
  checklist_respondido: "Checklist respondido",
  foto_incluida: "Foto incluída",
  foto_removida: "Foto removida",
  aceite: "Aceite do cliente registrado",
  aceite_anonimizado: "Aceite anonimizado a pedido do titular (LGPD)",
};

function titleOf(event: ServiceOrderEvent): string {
  if (event.kind === "transicao" && event.toStatus) {
    const from = event.fromStatus ? `${STATUS_LABELS[event.fromStatus]} → ` : "";
    return `${from}${STATUS_LABELS[event.toStatus]}`;
  }
  // G-19: tipo novo que a tela ainda não conhece não aparece como código cru.
  return KIND_LABELS[event.kind] ?? "Atualização do histórico";
}

/** F5-E5 — linha do tempo da OS: os eventos do servidor, do mais antigo ao mais novo, com motivo e horário de Brasília. */
export function ServiceOrderTimeline({ orderId, enabled = true }: { orderId: string; enabled?: boolean }) {
  const companyZone = useCompanyZone();
  const events = useServiceOrderEvents(orderId, enabled);
  return (
    <section aria-labelledby="os-linha-do-tempo" className="space-y-3 rounded-lg border border-border p-4">
      <h2 id="os-linha-do-tempo" className="text-base font-semibold">Linha do tempo</h2>
      {events.isPending ? <p role="status" className="text-sm text-muted-foreground">Carregando a linha do tempo…</p> : null}
      {events.isError ? <p className="text-sm text-danger">Não foi possível carregar a linha do tempo. Tente de novo em instantes.</p> : null}
      {events.isSuccess && events.data.length === 0 ? <p className="text-sm text-muted-foreground">Ainda não há eventos.</p> : null}
      {events.isSuccess && events.data.length > 0 ? (
        <ol aria-label="Linha do tempo da ordem de serviço" className="space-y-2">
          {events.data.map((event) => (
            <li key={event.seq} className="rounded-md border border-border p-2 text-sm">
              <p className="font-medium">{titleOf(event)}</p>
              {event.reason ? <p className="break-words text-muted-foreground">{event.reason}</p> : null}
              <p className="text-xs text-muted-foreground">{dateTimeBr(event.occurredAt, companyZone)}</p>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}
