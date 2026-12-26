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

import { REASON_MAX, REASON_MIN, aiRequestErrorMessage, type AiRequest } from "./api";
import { useResolveAiRequest } from "./hooks";

export interface ResolveDialogProps {
  request: Pick<AiRequest, "pedido" | "titulo" | "conexao" | "naoAconteceuApos">;
  happened: boolean;
  onClose: () => void;
}

/** A resposta não se troca depois, e a IA lê o motivo: por isso a confirmação à parte. */
export function ResolveDialog({ request, happened, onClose }: ResolveDialogProps) {
  const fieldId = useId();
  const [reason, setReason] = useState("");
  const [fieldError, setFieldError] = useState<string>();
  const [serverError, setServerError] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const resolve = useResolveAiRequest(request.pedido);
  const answer = happened ? "Aconteceu" : "Não aconteceu";

  const submit = () => {
    if (resolve.isPending) return;
    const motivo = reason.trim();
    if (motivo.length < REASON_MIN) {
      setFieldError(motivo ? `Escreva um pouco mais: pelo menos ${REASON_MIN} letras.` : "Escreva como você conferiu.");
      field.current?.focus();
      return;
    }
    setServerError(null);
    resolve.mutate({ aconteceu: happened, motivo }, {
      onSuccess: () => { toast.success("Resposta gravada", { description: `${request.titulo}: ${answer.toLowerCase()}.` }); onClose(); },
      onError: (error) => setServerError(aiRequestErrorMessage(error)),
    });
  };

  return (
    <AlertDialog open onOpenChange={(next) => { if (!next && !resolve.isPending) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{answer}: {request.titulo}</AlertDialogTitle>
          <AlertDialogDescription>
            {happened ? "O pedido fica como feito. " : "O pedido fica como não feito, e a IA pode pedir de novo. Se a ação ainda tentar terminar, o DZ23 desfaz a gravação ou avisa aqui. "}
            {happened && request.naoAconteceuApos ? "A ação ainda pode terminar: responda só se você já viu o resultado. " : ""}
            Nada é executado agora. Seu nome fica registrado, e a resposta não pode ser trocada depois.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor={fieldId}>Como você conferiu?</Label>
          <Textarea
            ref={field}
            id={fieldId}
            rows={3}
            maxLength={REASON_MAX}
            value={reason}
            required
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={`${fieldId}-aviso${fieldError ? ` ${fieldId}-erro` : ""}`}
            onChange={(event) => { setReason(event.target.value); setFieldError(undefined); }}
          />
          <FieldError id={`${fieldId}-erro`} message={fieldError} />
          <p id={`${fieldId}-aviso`} className="text-xs text-muted-foreground">
            A IA da conexão {request.conexao} vai ler este texto. O DZ23 esconde dela documento, telefone e e-mail, mas não escreva senha nem dado de outra pessoa.
          </p>
        </div>
        {serverError ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-foreground">{serverError}</p> : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={resolve.isPending}>Voltar</AlertDialogCancel>
          <Button type="button" disabled={resolve.isPending} onClick={submit}>{resolve.isPending ? "Gravando…" : `Gravar: ${answer.toLowerCase()}`}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
