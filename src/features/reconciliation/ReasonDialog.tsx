import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

import { InlineError } from "./fields";

export interface ReasonDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** O que a ação faz (ou desfaz), dito ANTES de confirmar. */
  description: ReactNode;
  /** Rótulo do campo de motivo. */
  reasonLabel?: string;
  minLength: number;
  maxLength?: number;
  confirmLabel: string;
  pendingLabel: string;
  pending: boolean;
  /** Erro do servidor (mensagem em português). */
  error: string | null;
  destructive?: boolean;
  onSubmit: (reason: string) => void;
}

/**
 * Pede o motivo (obrigatório, com mínimo) e só então envia. Sem o motivo nada vai ao servidor: o campo recebe o foco e a
 * mensagem diz quantas letras faltam.
 */
export function ReasonDialog({
  open,
  onOpenChange,
  title,
  description,
  reasonLabel = "Motivo",
  minLength,
  maxLength = 500,
  confirmLabel,
  pendingLabel,
  pending,
  error,
  destructive = false,
  onSubmit,
}: ReasonDialogProps) {
  const [reason, setReason] = useState("");
  const [touched, setTouched] = useState(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const helpId = useId();
  const errorId = useId();
  const trimmed = reason.trim();
  const tooShort = trimmed.length < minLength;
  const invalid = touched && tooShort;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    if (tooShort) {
      setTouched(true);
      fieldRef.current?.focus();
      return;
    }
    onSubmit(trimmed);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) { setReason(""); setTouched(false); } onOpenChange(next); }}>
      <DialogContent className="max-w-lg">
        <form onSubmit={submit} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="space-y-2">{description}</DialogDescription>
          </DialogHeader>
          <Field label={reasonLabel}>
            <Textarea
              ref={fieldRef}
              value={reason}
              maxLength={maxLength}
              rows={3}
              required
              aria-invalid={invalid || undefined}
              aria-describedby={`${helpId}${invalid ? ` ${errorId}` : ""}`}
              onChange={(event) => setReason(event.target.value)}
              onBlur={() => setTouched(true)}
            />
          </Field>
          <p id={helpId} className="text-xs text-muted-foreground">De {minLength} a {maxLength} letras. Fica registrado na trilha, com o seu nome.</p>
          {invalid ? <InlineError id={errorId}>{`Diga o motivo (pelo menos ${minLength} letras).`}</InlineError> : null}
          <InlineError>{error}</InlineError>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
            <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={pending} aria-busy={pending}>
              {pending ? pendingLabel : confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
