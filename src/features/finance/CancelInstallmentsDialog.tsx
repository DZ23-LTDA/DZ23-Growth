import { useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { FieldError } from "@/features/catalog/fields";

import { financeErrorInfo } from "./api";
import { notifyChargeOutcomes } from "./charge-notices";
import { useCancelInstallments } from "./hooks";

export interface CancelInstallmentsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: ReadonlyArray<{ installmentId: string; description: string }>;
  onDone?: () => void;
}

/**
 * F3-I1 — "Excluir" parcela sem pagamento (o servidor cancela; fica no histórico). Parcela com pagamento não
 * entra: o servidor responde 409 e pede para desfazer o pagamento antes. Cobrança viva é cancelada junto.
 */
export function CancelInstallmentsDialog({ open, onOpenChange, items, onDone }: CancelInstallmentsDialogProps) {
  const [reason, setReason] = useState("");
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const cancel = useCancelInstallments();

  if (items.length === 0) return null;

  const confirm = async () => {
    if (busyRef.current) return;
    setProblem(null);
    if (reason.trim().length < 3) {
      setFieldError("Explique o motivo (pelo menos 3 letras).");
      return;
    }
    setFieldError(undefined);
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await cancel.mutateAsync({ installmentIds: items.map((item) => item.installmentId), reason: reason.trim() });
      notifyChargeOutcomes(result.charges, result.cancelled === 1 ? "Parcela excluída." : `${result.cancelled} parcelas excluídas.`);
      onDone?.();
      onOpenChange(false);
    } catch (error) {
      setProblem(financeErrorInfo(error).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{items.length === 1 ? "Excluir parcela" : `Excluir ${items.length} parcelas`}</DialogTitle>
          <DialogDescription>
            {items.length === 1 ? `${items[0]!.description}. ` : ""}A parcela deixa de contar nos saldos e fica registrada no histórico com o motivo. Se já houve pagamento, desfaça o pagamento antes.
          </DialogDescription>
        </DialogHeader>
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</p> : null}
        <div className="space-y-1">
          <Field label="Motivo">
            <Textarea value={reason} rows={3} maxLength={500} disabled={busy} aria-invalid={fieldError ? true : undefined} onChange={(event) => { setReason(event.target.value); setFieldError(undefined); }} />
          </Field>
          <FieldError id="excluir-motivo-erro" message={fieldError} />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Excluir
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
