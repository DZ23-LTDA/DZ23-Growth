import { Checkbox } from "@/components/ui/checkbox";

import { parseQuantityMachine } from "../../../backend/shared/src/quantity";

import type { Divergence } from "./api";
import { formatCents, formatQty } from "./format";
import { DIVERGENCE_LABEL, divergenceKindIsMoney } from "./labels";
import { StatusBadge } from "./parts";

/** O servidor manda o esperado e o recebido como texto de máquina ("10.000" ou centavos "1200"): aqui só se escreve. */
function readValue(divergence: Divergence, text: string): string {
  try {
    return divergenceKindIsMoney(divergence.kind) ? formatCents(Number(text)) : formatQty(parseQuantityMachine(text));
  } catch {
    return text;
  }
}

export interface DivergencesPanelProps {
  divergences: Divergence[];
  /** Divergências que ainda precisam de aceite, como o servidor listou. */
  pendingIds: string[];
  /** Quem pede pode aceitar (purchases.approve). */
  canAccept: boolean;
  accepted: ReadonlySet<string>;
  onToggle: (id: string, accepted: boolean) => void;
  /** Nome do produto da linha (a divergência só traz o id da linha). */
  describeLine?: (lineId: string) => string;
}

/**
 * F5-F1 — conferência: o que veio diferente do pedido, em destaque. Divergência que bloqueia pede o aceite de quem tem
 * `purchases.approve`; sem o aceite, "Confirmar" fica travado (o servidor também recusa).
 */
export function DivergencesPanel({ divergences, pendingIds, canAccept, accepted, onToggle, describeLine }: DivergencesPanelProps) {
  if (divergences.length === 0) return <p className="text-sm text-muted-foreground">Nenhuma divergência: o que chegou confere com o pedido.</p>;
  const pending = new Set(pendingIds);
  return (
    <section aria-label="Divergências da conferência" className="space-y-2">
      <h3 className="text-sm font-semibold">Divergências</h3>
      <ul className="space-y-2">
        {divergences.map((divergence) => {
          const needsAccept = pending.has(divergence.id);
          const checkboxId = `divergencia-${divergence.id}`;
          const done = accepted.has(divergence.id) || Boolean(divergence.acceptedAt);
          return (
            <li key={divergence.id} className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
              <p className="font-medium">{DIVERGENCE_LABEL[divergence.kind]}{describeLine ? ` — ${describeLine(divergence.lineId)}` : ""}</p>
              <p className="text-muted-foreground">{`Esperado ${readValue(divergence, divergence.expected)} · Recebido ${readValue(divergence, divergence.received)}`}</p>
              {needsAccept ? (
                canAccept ? (
                  <div className="mt-2 flex items-center gap-2">
                    <Checkbox id={checkboxId} checked={done} onCheckedChange={(checked) => onToggle(divergence.id, checked === true)} />
                    <label htmlFor={checkboxId} className="text-sm">Aceitar esta divergência</label>
                  </div>
                ) : (
                  <p className="mt-2 text-xs font-medium text-danger">Precisa do aceite de alguém com permissão de aprovar compras.</p>
                )
              ) : divergence.acceptedAt ? (
                <div className="mt-2"><StatusBadge label="Aceita" tone="success" /></div>
              ) : (
                <p className="mt-2 text-xs text-muted-foreground">Informativa: o saldo do pedido fica em aberto.</p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
