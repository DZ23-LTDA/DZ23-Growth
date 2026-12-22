import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { posErrorInfo, type PosTerminal, type Shift } from "./api";
import { parseMoneyToCents } from "./format";
import { useOpenShift } from "./hooks";

export interface OpenShiftDialogProps {
  terminal: PosTerminal;
  defaultOperator: string;
  onOpened: (shift: Shift) => void;
}

/**
 * F5-D7 (ADR-0008 §2.1) — abrir turno no terminal: operador, valor inicial em dinheiro (centavos) e chave de envio. Terminal com
 * turno aberto ou em fechamento → `409 POS_SHIFT_ALREADY_OPEN` (a mensagem do servidor diz o que fazer). Abrir exige internet.
 */
export function OpenShiftDialog({ terminal, defaultOperator, onOpened }: OpenShiftDialogProps) {
  const mutation = useOpenShift();
  const keys = useRef(createIdempotencyKeeper("turno")).current;
  const [operator, setOperator] = useState(defaultOperator);
  const [initialText, setInitialText] = useState("0,00");
  const [error, setError] = useState<string | null>(null);
  const initialAmountCents = parseMoneyToCents(initialText);
  const valid = operator.trim().length > 0 && initialAmountCents !== null;

  const submit = () => {
    if (!valid || mutation.isPending || initialAmountCents === null) return;
    setError(null);
    const input = { terminalId: terminal.id, initialAmountCents, operator: operator.trim() };
    mutation.mutate(
      { idempotencyKey: keys.keyFor(JSON.stringify(input)), ...input },
      { onSuccess: (shift) => { keys.reset(); onOpened(shift); }, onError: (failure) => setError(posErrorInfo(failure).message) },
    );
  };

  return (
    <form aria-label="Abrir turno" className="max-w-md space-y-3 rounded-lg border p-4 text-sm" onSubmit={(event) => { event.preventDefault(); submit(); }}>
      <h2 className="text-base font-semibold">{`Abrir turno no ${terminal.name}`}</h2>
      <div className="space-y-1">
        <label htmlFor="turno-operador" className="font-medium">Operador</label>
        <Input id="turno-operador" className="h-11" maxLength={160} value={operator} onChange={(event) => setOperator(event.target.value)} />
      </div>
      <div className="space-y-1">
        <label htmlFor="turno-inicial" className="font-medium">Valor inicial em dinheiro</label>
        <Input id="turno-inicial" inputMode="decimal" className="h-11" value={initialText} onChange={(event) => setInitialText(event.target.value)} />
      </div>
      {error ? <p role="alert" className="text-destructive">{error}</p> : null}
      <Button type="submit" className="h-12 w-full text-base" disabled={!valid || mutation.isPending} aria-busy={mutation.isPending}>Abrir turno</Button>
    </form>
  );
}
