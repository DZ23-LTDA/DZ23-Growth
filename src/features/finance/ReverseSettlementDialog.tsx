import { useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { FieldError } from "@/features/catalog/fields";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { financeErrorInfo } from "./api";
import { brl, dateBr } from "./format";
import { useReverseSettlement } from "./hooks";

export interface ReverseSettlementDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  settlement: { id: string; paidOn: string; totalCents: number } | null;
  onDone?: () => void;
}

/**
 * F3-I1 — "Desfazer pagamento" (estorno): pede o motivo, que fica no histórico. O servidor grava um lançamento
 * contrário, sem apagar o pagamento; a parcela volta a ficar em aberto. Só quem tem "aprovar" chega aqui.
 */
export function ReverseSettlementDialog({ open, onOpenChange, settlement, onDone }: ReverseSettlementDialogProps) {
  const [reason, setReason] = useState("");
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const keeper = useRef(createIdempotencyKeeper("estorno"));
  const reverse = useReverseSettlement();

  if (!settlement) return null;

  const confirm = async () => {
    if (busyRef.current) return;
    setProblem(null);
    const text = reason.trim();
    if (text.length < 3) {
      setFieldError("Explique o motivo (pelo menos 3 letras).");
      return;
    }
    setFieldError(undefined);
    busyRef.current = true;
    setBusy(true);
    try {
      await reverse.mutateAsync({ settlementId: settlement.id, reason: text, idempotencyKey: keeper.current.keyFor(`${settlement.id}|${text}`) });
      keeper.current.reset();
      toast.success("Pagamento desfeito. A parcela voltou a ficar em aberto.");
      onDone?.();
      onOpenChange(false);
    } catch (error) {
      setProblem(financeErrorInfo(error, undefined, { idempotent: true }).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Desfazer pagamento</DialogTitle>
          <DialogDescription>{`Pagamento de ${brl(settlement.totalCents)} feito em ${dateBr(settlement.paidOn)}. O pagamento não é apagado: fica registrado com o desfazimento e o motivo.`}</DialogDescription>
        </DialogHeader>
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</p> : null}
        <div className="space-y-1">
          <Field label="Motivo">
            <Textarea value={reason} rows={3} maxLength={500} disabled={busy} aria-invalid={fieldError ? true : undefined} aria-describedby={fieldError ? "estorno-motivo-erro" : undefined} onChange={(event) => { setReason(event.target.value); setFieldError(undefined); }} />
          </Field>
          <FieldError id="estorno-motivo-erro" message={fieldError} />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Desfazer pagamento
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
