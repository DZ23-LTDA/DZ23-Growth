import { ArrowDownLeft, ArrowUpRight } from "lucide-react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";

import type { PosTerminal, Shift, ShiftSummary } from "./api";
import { formatCents, formatDateTimeBR, plural, SHIFT_STATUS_LABEL } from "./format";

export interface ShiftBarProps {
  terminal: PosTerminal;
  shift: Shift;
  offline: boolean;
  canCreate: boolean;
  canEdit: boolean;
  busy: boolean;
  onStartClosing: () => void;
  onCancelClosing: () => void;
  onCountAndClose: () => void;
  onMovement: (type: "sangria" | "suprimento") => void;
}

const ONLINE_ONLY = "Exige internet.";

/**
 * F5-D7 (ADR-0008 §2.2) — barra do turno: terminal, operador, aberto desde, situação e as ações do turno. Em "fechando" as
 * vendas param ("Caixa em fechamento — vendas paradas") e "Cancelar fechamento" volta a vender. Abrir, fechar, sangria e
 * suprimento exigem internet (O7 mantido).
 */
export function ShiftBar({ terminal, shift, offline, canCreate, canEdit, busy, onStartClosing, onCancelClosing, onCountAndClose, onMovement }: ShiftBarProps) {
  const companyZone = useCompanyZone();
  const closing = shift.status === "fechando";
  return (
    <section aria-label="Turno do caixa" className="space-y-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
        <p className="text-base font-semibold">{terminal.name}</p>
        <p>{`Operador: ${shift.operator}`}</p>
        <p>{`Aberto desde ${formatDateTimeBR(shift.openedAt, companyZone)}`}</p>
        <p>{`Situação: ${SHIFT_STATUS_LABEL[shift.status]}`}</p>
        <p>{`Dinheiro inicial: ${formatCents(shift.initialAmountCents)}`}</p>
      </div>
      {shift.summary ? <ShiftSummaryView summary={shift.summary} /> : null}
      {closing ? (
        <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3">
          <p role="status" className="font-semibold text-amber-900">Caixa em fechamento — vendas paradas</p>
          <div className="flex flex-wrap gap-2">
            {canEdit ? (
              <>
                <Button type="button" className="h-11" onClick={onCountAndClose} disabled={offline} title={offline ? ONLINE_ONLY : undefined}>Contar e fechar</Button>
                <Button type="button" variant="outline" className="h-11" onClick={onCancelClosing} disabled={offline || busy} title={offline ? ONLINE_ONLY : undefined}>Cancelar fechamento</Button>
              </>
            ) : <p className="text-sm">Seu perfil não fecha o caixa: chame quem fecha.</p>}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {canCreate ? (
            <>
              <Button type="button" variant="outline" className="h-11" disabled={offline} title={offline ? ONLINE_ONLY : undefined} onClick={() => onMovement("suprimento")}>
                <ArrowDownLeft className="mr-1 h-4 w-4" aria-hidden="true" /> Suprimento
              </Button>
              <Button type="button" variant="outline" className="h-11" disabled={offline} title={offline ? ONLINE_ONLY : undefined} onClick={() => onMovement("sangria")}>
                <ArrowUpRight className="mr-1 h-4 w-4" aria-hidden="true" /> Sangria
              </Button>
            </>
          ) : null}
          {canEdit ? (
            <>
              <Button type="button" variant="outline" className="h-11" disabled={offline || busy} title={offline ? ONLINE_ONLY : undefined} onClick={onStartClosing}>Iniciar fechamento</Button>
              <Button type="button" className="h-11" disabled={offline} title={offline ? ONLINE_ONLY : undefined} onClick={onCountAndClose}>Fechar</Button>
            </>
          ) : null}
        </div>
      )}
    </section>
  );
}

/**
 * G-05 + P-D7-a — resumo do turno com os números que o SERVIDOR calculou (`shift.summary`): vendas, canceladas, total vendido e
 * ticket médio. Nada é contado nem somado no navegador (a lista de vendas é paginada e não serve de contagem). O esperado em
 * caixa continua no fechamento.
 */
function ShiftSummaryView({ summary }: { summary: ShiftSummary }) {
  return (
    <section aria-label="Resumo do turno" className="grid grid-cols-2 gap-2 rounded-md bg-muted p-2 text-sm sm:grid-cols-4">
      <div><p className="text-xs text-muted-foreground">Vendas</p><p className="font-semibold">{plural(summary.salesCount, "venda", "vendas")}</p></div>
      <div><p className="text-xs text-muted-foreground">Canceladas</p><p className="font-semibold">{plural(summary.canceledCount, "cancelada", "canceladas")}</p></div>
      <div><p className="text-xs text-muted-foreground">Total vendido</p><p className="font-semibold">{formatCents(summary.totalSoldCents)}</p></div>
      <div><p className="text-xs text-muted-foreground">Ticket médio</p><p className="font-semibold">{formatCents(summary.averageTicketCents)}</p></div>
    </section>
  );
}