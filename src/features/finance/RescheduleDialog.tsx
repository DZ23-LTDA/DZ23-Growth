import { useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { FieldError } from "@/features/catalog/fields";

import { financeErrorInfo } from "./api";
import { notifyChargeOutcomes } from "./charge-notices";
import { dateBr } from "./format";
import { useReschedule } from "./hooks";

export interface RescheduleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: { installmentId: string; description: string; dueDate: string } | null;
  onDone?: () => void;
}

/**
 * F3-I1 — "Reprogramar vencimento" da parcela, com motivo. Cobrança viva da parcela é cancelada pelo servidor
 * (E1); o resultado de cada cobrança vira o aviso certo (cancelada, encerrada ou "continua ativa").
 */
export function RescheduleDialog({ open, onOpenChange, target, onDone }: RescheduleDialogProps) {
  const [dueDate, setDueDate] = useState("");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<{ dueDate?: string; reason?: string }>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const reschedule = useReschedule();

  if (!target) return null;

  const confirm = async () => {
    if (busyRef.current) return;
    setProblem(null);
    const found: { dueDate?: string; reason?: string } = {};
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(dueDate)) found.dueDate = "Informe o novo vencimento.";
    if (reason.trim().length < 3) found.reason = "Explique o motivo (pelo menos 3 letras).";
    setErrors(found);
    if (found.dueDate || found.reason) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await reschedule.mutateAsync({ installmentId: target.installmentId, dueDate, reason: reason.trim() });
      notifyChargeOutcomes(result.charges, "Vencimento alterado.");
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
          <DialogTitle>Reprogramar vencimento</DialogTitle>
          <DialogDescription>{`${target.description} · vence em ${dateBr(target.dueDate)}. Se houver cobrança (boleto ou Pix) desta parcela, o sistema tenta cancelá-la.`}</DialogDescription>
        </DialogHeader>
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</p> : null}
        <div className="space-y-3">
          <div className="space-y-1">
            <Field label="Novo vencimento">
              <Input type="date" value={dueDate} disabled={busy} aria-invalid={errors.dueDate ? true : undefined} onChange={(event) => setDueDate(event.target.value)} />
            </Field>
            <FieldError id="reprogramar-data-erro" message={errors.dueDate} />
          </div>
          <div className="space-y-1">
            <Field label="Motivo">
              <Textarea value={reason} rows={3} maxLength={500} disabled={busy} aria-invalid={errors.reason ? true : undefined} onChange={(event) => setReason(event.target.value)} />
            </Field>
            <FieldError id="reprogramar-motivo-erro" message={errors.reason} />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" disabled={busy} onClick={() => void confirm()}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Reprogramar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
