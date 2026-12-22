import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { posErrorInfo, type Shift } from "./api";
import { formatCents, parseMoneyToCents } from "./format";
import { useCashMovement } from "./hooks";

export interface CashMovementDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  shift: Shift;
  type: "sangria" | "suprimento";
}

/**
 * F5-D7 — sangria (retirada) e suprimento (reforço) com motivo obrigatório e chave de envio estável (o servidor deduplica).
 * Sangria acima do dinheiro esperado → `409 POS_CASH_INSUFFICIENT` com o disponível (a mensagem do servidor aparece aqui). Em
 * "fechando" o servidor recusa (`409 POS_SHIFT_CLOSING`): cancele o fechamento para movimentar.
 */
export function CashMovementDialog({ open, onOpenChange, shift, type }: CashMovementDialogProps) {
  const mutation = useCashMovement(shift.id);
  const keys = useRef(createIdempotencyKeeper(type)).current;
  const [amountText, setAmountText] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<number | null>(null);
  const amountCents = parseMoneyToCents(amountText);
  const title = type === "sangria" ? "Sangria" : "Suprimento";
  const valid = amountCents !== null && amountCents > 0 && reason.trim().length > 0 && reason.trim().length <= 500;

  const submit = () => {
    if (!valid || mutation.isPending || amountCents === null) return;
    setError(null);
    setDone(null);
    mutation.mutate(
      { idempotencyKey: keys.keyFor(`${shift.id}:${type}:${amountCents}:${reason.trim()}`), type, amountCents, reason: reason.trim() },
      {
        onSuccess: (result) => { keys.reset(); setDone(result.movement.amountCents); setAmountText(""); setReason(""); },
        onError: (failure) => {
          const info = posErrorInfo(failure);
          const available = typeof info.details.availableCents === "number" ? ` Disponível no caixa: ${formatCents(info.details.availableCents)}.` : "";
          setError(`${info.message}${available}`);
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{type === "sangria" ? "Retirada de dinheiro da gaveta, com o motivo." : "Reforço de dinheiro na gaveta (troco), com o motivo."}</DialogDescription>
        </DialogHeader>
        <form className="space-y-3 text-sm" onSubmit={(event) => { event.preventDefault(); submit(); }} aria-label={title}>
          <div className="space-y-1">
            <label htmlFor={`mov-${type}-valor`} className="font-medium">Valor</label>
            <Input id={`mov-${type}-valor`} inputMode="decimal" placeholder="0,00" className="h-11" value={amountText} onChange={(event) => setAmountText(event.target.value)} />
          </div>
          <div className="space-y-1">
            <label htmlFor={`mov-${type}-motivo`} className="font-medium">Motivo</label>
            <Input id={`mov-${type}-motivo`} className="h-11" maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
          </div>
          {done !== null ? <p role="status" className="text-emerald-700">{`${title} de ${formatCents(done)} ${type === "sangria" ? "registrada" : "registrado"}.`}</p> : null}
          {error ? <p role="alert" className="text-destructive">{error}</p> : null}
          <DialogFooter className="gap-2">
            <Button type="button" variant="ghost" className="h-11" onClick={() => onOpenChange(false)}>Voltar</Button>
            <Button type="submit" className="h-11" disabled={!valid || mutation.isPending} aria-busy={mutation.isPending}>{`Registrar ${title.toLowerCase()}`}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
