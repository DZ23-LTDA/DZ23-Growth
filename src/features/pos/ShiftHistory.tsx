import { useCompanyZone } from "@/contexts/company-zone";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";

import { posErrorInfo, type ShiftEvent } from "./api";
import { formatCents, formatDateTimeBR, formatSignedCents, METHOD_LABEL } from "./format";
import { useShiftHistory } from "./hooks";

const EVENT_LABEL: Record<ShiftEvent["eventType"], string> = {
  aberto: "Aberto",
  suprimento: "Suprimento",
  sangria: "Sangria",
  fechamento_iniciado: "Fechamento iniciado",
  fechamento_cancelado: "Fechamento cancelado",
  fechamento: "Fechado",
  fechamento_forcado: "Fechamento forçado",
  reabertura: "Reaberto",
  divergencia_aceita: "Divergência aceita",
  venda_apos_fechamento: "Venda após o fechamento",
  estorno_venda: "Dinheiro devolvido em cancelamento",
};

/**
 * F5-D7 (ADR-0008 §2.4) — histórico do turno: os eventos em ordem e TODOS os fechamentos numerados (`closing_seq`), inclusive os
 * que deixaram de valer por uma reabertura. Só leitura do que o servidor gravou.
 */
export function ShiftHistory({ shiftId }: { shiftId: string }) {
  const companyZone = useCompanyZone();
  const query = useShiftHistory(shiftId);
  const kind = useScreenState(query, { isEmpty: () => false });
  if (kind === "forbidden" || kind === "error" || kind === "offline") {
    return <ScreenState kind={kind} headingLevel="h2" description={kind === "error" ? posErrorInfo(query.error).message : undefined}
      action={kind === "error" ? { label: "Tentar de novo", onClick: () => void query.refetch() } : undefined} />;
  }
  if (!query.data) return <ScreenState kind="loading" headingLevel="h2" />;
  const { closings, events } = query.data;
  const current = closings.at(-1)?.closingSeq ?? 0;
  const reopened = query.data.shift.status === "aberto" || query.data.shift.status === "fechando";

  return (
    <div className="space-y-4">
      {closings.length === 0 ? <p className="text-sm text-muted-foreground">Este turno ainda não foi fechado.</p> : null}
      {closings.map((closing) => {
        const valid = closing.closingSeq === current && !reopened;
        const name = `Fechamento ${closing.closingSeq} (${valid ? "vigente" : "deixou de valer"})`;
        return (
          <section key={closing.closingSeq} aria-label={name} className="space-y-2 rounded-lg border p-3 text-sm">
            <h3 className="font-semibold">{name}</h3>
            <ul className="space-y-1">
              {closing.lines.map((line) => (
                <li key={line.method}>
                  <p>{`${METHOD_LABEL[line.method]}: esperado ${formatCents(line.expectedCents)} · contado ${formatCents(line.informedCents)} · diferença ${formatSignedCents(line.differenceCents)}`}</p>
                  {line.justification ? <p className="text-xs text-muted-foreground">{line.justification}</p> : null}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {events.length > 0 ? (
        <section aria-label="Eventos" className="space-y-2">
          <h3 className="text-sm font-semibold">Eventos do turno</h3>
          <ol aria-label="Eventos do turno" className="space-y-1 text-sm">
            {events.map((event) => (
              <li key={event.id} className="rounded-md border p-2">
                <p>
                  <span className="font-medium">{EVENT_LABEL[event.eventType] ?? event.eventType}</span>
                  {` · ${formatDateTimeBR(event.createdAt, companyZone)}`}
                  {event.closingSeq ? ` · fechamento ${event.closingSeq}` : ""}
                  {event.amountCents !== null ? ` · ${formatCents(event.amountCents)}` : ""}
                </p>
                {event.reason ? <p className="text-xs text-muted-foreground">{`Motivo: ${event.reason}`}</p> : null}
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </div>
  );
}
