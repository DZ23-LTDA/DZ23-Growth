import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { isForbidden } from "@/components/ds/useScreenState";

import type { AccountMovement, BankAccount } from "./api";
import { formatCents, formatDateBR } from "./format";
import { useAccountMovements } from "./hooks";

export interface AccountMovementsProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  account: BankAccount | null;
}

/** F3-TARIFA: a tarifa do provedor de cobrança entra na conta como despesa de origem `cobranca`. */
const PROVIDER_FEE_ORIGIN = "cobranca";
const MINUS = "−";

function MovementLine({ movement }: { movement: AccountMovement }) {
  const incoming = movement.direction === "receber";
  // Tarifa é despesa: um recebimento de origem "cobranca" é o valor pago pelo cliente, não tarifa.
  const fee = movement.direction === "pagar" && movement.origin === PROVIDER_FEE_ORIGIN;
  return (
    <li className="flex items-start justify-between gap-3 border-b border-border py-3 last:border-b-0">
      <div className="min-w-0 space-y-0.5">
        <p className="break-words text-sm font-medium text-foreground">{movement.description}</p>
        <p className="break-words text-xs text-muted-foreground">
          {movement.partyName ? `${movement.partyName} · ` : ""}Vencimento {formatDateBR(movement.dueDate)}
        </p>
        {fee ? (
          <span className="inline-block rounded-md border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground">Tarifa do provedor</span>
        ) : null}
      </div>
      <span className={`shrink-0 text-sm font-semibold tabular-nums ${incoming ? "text-success" : "text-foreground"}`}>
        {incoming ? "+" : MINUS} {formatCents(movement.paidCents)}
      </span>
    </li>
  );
}

/**
 * F3-I2 — o que já foi pago ou recebido numa conta, em painel lateral. A tarifa que o provedor de
 * cobrança desconta aparece como "Tarifa do provedor" (despesa lançada na própria conta). O servidor
 * ainda não tem um extrato do razão por conta: esta lista vem dos títulos baixados nela.
 */
export function AccountMovements({ open, onOpenChange, account }: AccountMovementsProps) {
  const movements = useAccountMovements(open && account ? account.id : null);
  if (!account) return null;

  let body;
  if (movements.isPending) {
    body = <p role="status" className="text-sm text-muted-foreground">Carregando os movimentos…</p>;
  } else if (movements.isError && isForbidden(movements.error)) {
    body = <ScreenState kind="forbidden" headingLevel="h2" title="Sem acesso" description="O seu perfil não vê os pagamentos e recebimentos." />;
  } else if (movements.isError) {
    body = <ScreenState kind="error" headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void movements.refetch() }} />;
  } else if (movements.data.length === 0) {
    body = <p className="text-sm text-muted-foreground">Nenhum pagamento ou recebimento nesta conta ainda.</p>;
  } else {
    body = (
      <div className="space-y-2">
        <ul aria-label="Movimentos">
          {movements.data.map((movement) => <MovementLine key={movement.installmentId} movement={movement} />)}
        </ul>
        <p className="text-xs text-muted-foreground">Mostra até 30 movimentos. O extrato completo do banco fica na conciliação.</p>
      </div>
    );
  }

  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title={`Movimentos de ${account.name}`}>
      {body}
    </SidePanel>
  );
}
