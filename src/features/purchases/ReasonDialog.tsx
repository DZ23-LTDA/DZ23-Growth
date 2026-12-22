import { useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

import { purchaseErrorInfo, type PurchaseErrorInfo } from "./api";
import { ActionError } from "./parts";

export interface ReasonDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  /** Pede o motivo (o servidor guarda no histórico). */
  onConfirm: (reason: string) => Promise<unknown>;
  onDone?: () => void;
}

/** Diálogo curto de uma ação que pede motivo (recusar, cancelar): descreve o efeito e exige o motivo. */
export function ReasonDialog({ open, onOpenChange, title, description, confirmLabel, onConfirm, onDone }: ReasonDialogProps) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PurchaseErrorInfo | null>(null);
  const [missing, setMissing] = useState(false);

  const close = (next: boolean) => {
    if (!next) {
      setReason("");
      setError(null);
      setMissing(false);
    }
    onOpenChange(next);
  };

  const submit = async () => {
    const text = reason.trim();
    if (!text) {
      setMissing(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onConfirm(text);
      close(false);
      onDone?.();
    } catch (failure) {
      setError(purchaseErrorInfo(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <Field label="Motivo">
          <Textarea value={reason} maxLength={500} aria-invalid={missing || undefined} onChange={(event) => { setReason(event.target.value); setMissing(false); }} />
        </Field>
        {missing ? <p role="alert" className="text-xs font-medium text-danger">Informe o motivo.</p> : null}
        <ActionError info={error} />
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => close(false)}>Voltar</Button>
          <Button type="button" disabled={busy} onClick={() => void submit()}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
