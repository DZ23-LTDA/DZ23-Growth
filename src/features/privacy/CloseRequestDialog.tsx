import { useId, useRef, useState } from "react";
import { toast } from "sonner";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { FieldError } from "@/features/catalog/fields";

import { privacyErrorMessage, type SubjectRequest } from "./api";
import { useCloseSubjectRequest } from "./hooks";

export type CloseOutcome = "complete" | "refuse";

const TEXTS: Record<CloseOutcome, { title: string; label: string; required: string; action: string; done: string }> = {
  complete: {
    title: "Concluir o pedido",
    label: "Resposta dada ao titular",
    required: "Escreva a resposta dada ao titular.",
    action: "Concluir pedido",
    done: "Pedido concluído",
  },
  refuse: {
    title: "Recusar o pedido",
    label: "Motivo da recusa",
    required: "Escreva o motivo da recusa.",
    action: "Recusar pedido",
    done: "Pedido recusado",
  },
};

export interface CloseRequestDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  request: Pick<SubjectRequest, "id" | "protocol">;
  outcome: CloseOutcome;
  onClosed?: () => void;
}

/**
 * F2-H4 — concluir (com a resposta) ou recusar (com o motivo) um pedido do titular. O texto fica
 * registrado no pedido e o pedido não volta a abrir: por isso a confirmação em diálogo.
 */
export function CloseRequestDialog({ open, onOpenChange, request, outcome, onClosed }: CloseRequestDialogProps) {
  const texts = TEXTS[outcome];
  const fieldId = useId();
  const errorId = `${fieldId}-erro`;
  const [text, setText] = useState("");
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [serverError, setServerError] = useState<string | null>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const close = useCloseSubjectRequest();

  const reset = () => {
    setText("");
    setFieldError(undefined);
    setServerError(null);
  };

  const submit = () => {
    if (close.isPending) return;
    if (!text.trim()) {
      setFieldError(texts.required);
      fieldRef.current?.focus();
      return;
    }
    setServerError(null);
    close.mutate(
      { id: request.id, outcome, text },
      {
        onSuccess: () => {
          toast.success(texts.done, { description: `Protocolo ${request.protocol}.` });
          reset();
          onOpenChange(false);
          onClosed?.();
        },
        onError: (failure) => setServerError(privacyErrorMessage(failure, "Não foi possível gravar agora. Tente de novo em instantes.")),
      },
    );
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && close.isPending) return;
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{texts.title} {request.protocol}</AlertDialogTitle>
          <AlertDialogDescription>O texto fica registrado no pedido e o pedido não pode ser reaberto.</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor={fieldId}>{texts.label}</Label>
          <Textarea
            ref={fieldRef}
            id={fieldId}
            rows={4}
            maxLength={10_000}
            value={text}
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={fieldError ? errorId : undefined}
            onChange={(event) => { setText(event.target.value); if (fieldError) setFieldError(undefined); }}
          />
          <FieldError id={errorId} message={fieldError} />
        </div>
        {serverError ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-foreground">{serverError}</p> : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={close.isPending}>Cancelar</AlertDialogCancel>
          <Button type="button" variant={outcome === "refuse" ? "destructive" : "default"} disabled={close.isPending} onClick={submit}>
            {texts.action}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
