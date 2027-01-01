import { useId, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useCompanyZone } from "@/contexts/company-zone";
import { FieldError } from "@/features/catalog/fields";
import { formatDateBR } from "@/features/parties/format";

import { changedHolds, LEGAL_HOLD_LABELS, privacyErrorMessage, type HoldSummary, type ResumedRequest, type SubjectRequest } from "./api";
import { announceResumed } from "./announce-resumed";
import { useDecideLegalHold } from "./hooks";

/**
 * R-SEG-19 — pedido de apagamento à espera de um processo: por que parou, o texto para responder ao titular e, para quem
 * administra a empresa, os processos e a decisão de seguir mesmo assim (motivo obrigatório, guardado no histórico). A decisão vale
 * só para os processos mostrados: se a lista mudou, a nova aparece e a pessoa decide de novo.
 */
export function LegalHoldNotice({ request, canApprove, onResumed }: { request: SubjectRequest; canApprove: boolean; onResumed?: (result: ResumedRequest) => void }) {
  const zone = useCompanyZone();
  const fieldId = useId();
  const errorId = `${fieldId}-erro`;
  const helpId = `${fieldId}-ajuda`;
  const [shown, setShown] = useState<HoldSummary[] | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | undefined>();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const decide = useDecideLegalHold();
  const hold = request.legalHold;
  if (!hold) return null;
  const deciding = shown !== null;
  const holds = shown ?? hold.holds ?? [];
  const stop = () => { setShown(null); setError(undefined); };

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
    decide.mutate({ requestId: request.id, reason, holdIds: holds.map((item) => item.id) }, {
      onSuccess: (result) => { announceResumed(result); setShown(null); setReason(""); onResumed?.(result); },
      onError: (failure) => {
        const current = changedHolds(failure);
        if (current) setShown(current);
        setError(current?.length === 0 ? "Não há mais processo aberto. Atualize a página: o apagamento continua sozinho."
          : privacyErrorMessage(failure, "Não foi possível gravar agora. Tente de novo em instantes."));
      },
    });
  };

  return (
    <div className="space-y-3 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">
      <p>
        <span className="font-medium">Aguardando desde {formatDateBR(hold.since, zone)}.</span>{" "}
        Os dados precisam ficar guardados por enquanto, por exigência legal.{holds.length > 0 ? " Quando os processos abaixo forem encerrados na aba Privacidade do cadastro, o apagamento continua." : " Quem administra a empresa cuida deste pedido."}
      </p>
      {holds.length > 0 ? (
        <ul aria-label={`Processos que seguram o pedido ${request.protocol}`} className="list-disc space-y-1 pl-5">
          {holds.map((item) => (
            <li key={item.id} className="break-words">{LEGAL_HOLD_LABELS[item.reason]}{item.reference ? `: ${item.reference}` : ""} (registrado em {formatDateBR(item.createdAt, zone)})</li>
          ))}
        </ul>
      ) : null}
      <div className="space-y-1">
        <p className="font-medium">Resposta para o titular</p>
        <p className="break-words">{hold.notice}</p>
        <Button type="button" size="sm" variant="outline" aria-label={`Copiar a resposta do pedido ${request.protocol}`} onClick={() => void copy()}>Copiar resposta</Button>
      </div>
      {!canApprove || holds.length === 0 ? null : deciding ? (
        <div className="space-y-1.5">
          <Label htmlFor={fieldId}>Por que apagar mesmo com {holds.length > 1 ? "estes processos abertos" : "este processo aberto"}?</Label>
          <Textarea ref={fieldRef} id={fieldId} rows={3} maxLength={1000} value={reason} aria-invalid={error ? true : undefined} aria-describedby={error ? `${errorId} ${helpId}` : helpId}
            onChange={(event) => { setReason(event.target.value); if (error) setError(undefined); }} />
          <FieldError id={errorId} message={error} />
          <p id={helpId} className="text-xs text-muted-foreground">Converse antes com o advogado ou o contador: o que for apagado não volta. A decisão vale só para {holds.length > 1 ? "os processos listados" : "o processo listado"} acima; o motivo e o seu nome ficam no histórico.</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="destructive" disabled={decide.isPending} onClick={submit}>{decide.isPending ? "Apagando…" : "Apagar mesmo assim"}</Button>
            <Button type="button" size="sm" variant="outline" disabled={decide.isPending} onClick={stop}>Cancelar</Button>
          </div>
        </div>
      ) : (
        <Button type="button" size="sm" variant="outline" aria-label={`Registrar decisão do pedido ${request.protocol}`} onClick={() => setShown(hold.holds ?? [])}>Registrar decisão de apagar</Button>
      )}
    </div>
  );
}
