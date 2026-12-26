import { useId, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useCompanyZone } from "@/contexts/company-zone";
import { FieldError } from "@/features/catalog/fields";
import { formatDateBR } from "@/features/parties/format";

import { LEGAL_HOLD_LABELS, privacyErrorMessage, type SubjectRequest } from "./api";
import { announceResumed } from "./announce-resumed";
import { useDecideLegalHold } from "./hooks";

/**
 * R-SEG-19 — pedido de apagamento à espera de um processo: por que parou, o texto para responder ao titular e, para quem
 * administra a empresa, a decisão de seguir mesmo assim (motivo obrigatório, guardado no histórico).
 */
export function LegalHoldNotice({ request, canApprove, onResumed }: { request: SubjectRequest; canApprove: boolean; onResumed?: () => void }) {
  const zone = useCompanyZone();
  const fieldId = useId();
  const errorId = `${fieldId}-erro`;
  const helpId = `${fieldId}-ajuda`;
  const [deciding, setDeciding] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | undefined>();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const decide = useDecideLegalHold();
  const hold = request.legalHold;
  if (!hold) return null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(hold.notice);
      toast.success("Resposta copiada", { description: "Envie ao titular pelo canal em que ele pediu." });
    } catch {
      toast.error("Não foi possível copiar", { description: "Selecione o texto e copie à mão." });
    }
  };

  const submit = () => {
    if (decide.isPending) return;
    if (reason.trim().length < 10) {
      setError("Escreva o motivo com pelo menos 10 letras.");
      fieldRef.current?.focus();
      return;
    }
    decide.mutate({ requestId: request.id, reason }, {
      onSuccess: (result) => { announceResumed(result); setDeciding(false); setReason(""); onResumed?.(); },
      onError: (failure) => setError(privacyErrorMessage(failure, "Não foi possível gravar agora. Tente de novo em instantes.")),
    });
  };

  return (
    <div className="space-y-3 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">
      <p>
        <span className="font-medium">Aguardando desde {formatDateBR(hold.since, zone)}.</span>{" "}
        Há processo aberto ligado a esta pessoa ({hold.reasons.map((item) => LEGAL_HOLD_LABELS[item]).join(", ")}). Enquanto ele estiver aberto, os dados ficam guardados. Quando for encerrado na aba Privacidade do cadastro, o apagamento continua.
      </p>
      <div className="space-y-1">
        <p className="font-medium">Resposta para o titular</p>
        <p className="break-words">{hold.notice}</p>
        <Button type="button" size="sm" variant="outline" aria-label={`Copiar a resposta do pedido ${request.protocol}`} onClick={() => void copy()}>Copiar resposta</Button>
      </div>
      {!canApprove ? null : deciding ? (
        <div className="space-y-1.5">
          <Label htmlFor={fieldId}>Por que apagar mesmo com o processo aberto?</Label>
          <Textarea ref={fieldRef} id={fieldId} rows={3} maxLength={1000} value={reason} aria-invalid={error ? true : undefined} aria-describedby={error ? `${errorId} ${helpId}` : helpId}
            onChange={(event) => { setReason(event.target.value); if (error) setError(undefined); }} />
          <FieldError id={errorId} message={error} />
          <p id={helpId} className="text-xs text-muted-foreground">Converse antes com o advogado ou o contador: o que for apagado não volta. O motivo e o seu nome ficam no histórico.</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="destructive" disabled={decide.isPending} onClick={submit}>{decide.isPending ? "Apagando…" : "Apagar mesmo assim"}</Button>
            <Button type="button" size="sm" variant="outline" disabled={decide.isPending} onClick={() => { setDeciding(false); setError(undefined); }}>Cancelar</Button>
          </div>
        </div>
      ) : (
        <Button type="button" size="sm" variant="outline" aria-label={`Registrar decisão do pedido ${request.protocol}`} onClick={() => setDeciding(true)}>Registrar decisão de apagar</Button>
      )}
    </div>
  );
}
