import { Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError } from "@/features/catalog/fields";

import { CRM_STANDARD_LOST_REASONS } from "../../../backend/shared/src/privacy-anonymization";

import { CRM_FORM_LIMITS, crmErrorInfo } from "./api";
import { CrmDialog } from "./CrmDialog";

export interface LoseDialogProps {
  open: boolean;
  /** Título da oportunidade. */
  title: string;
  /** Grava a perda (rota `/lose` ou `/move` para a etapa de perda). Erro: fica aberto e mostra. */
  onConfirm: (reason: string) => Promise<void> | void;
  onCancel: () => void;
}

/** Atalhos de motivo (F2-FIX11: os mesmos que a anonimização do titular mantém — `backend/shared`). */
const COMMON_REASONS = CRM_STANDARD_LOST_REASONS;
const REQUIRED_MESSAGE = "Informe o motivo da perda (ex.: preço, prazo, concorrente).";

/**
 * F2-G10 — "Perdeu": o motivo é obrigatório (a C7 responde 422 sem ele). Atalhos para os motivos
 * mais comuns preenchem o campo; a pessoa pode completar o texto.
 */
export function LoseDialog({ open, title, onConfirm, onCancel }: LoseDialogProps) {
  const baseId = useId();
  const fieldId = `${baseId}-motivo`;
  const errorId = `${fieldId}-erro`;
  const helpId = `${fieldId}-ajuda`;
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [focusTick, setFocusTick] = useState(0);
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  // Cada abertura começa limpa (ajuste na renderização, sem efeito).
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const key = open ? title : null;
  if (key !== openedFor) {
    setOpenedFor(key);
    setReason("");
    setError(null);
    setProblem(null);
    setPending(false);
  }

  useEffect(() => {
    if (focusTick > 0) fieldRef.current?.focus();
  }, [focusTick]);

  const submit = async () => {
    const clean = reason.trim();
    setProblem(null);
    if (!clean) {
      setError(REQUIRED_MESSAGE);
      setFocusTick((tick) => tick + 1);
      return;
    }
    setPending(true);
    try {
      await onConfirm(clean);
    } catch (failure) {
      const info = crmErrorInfo(failure);
      if (info.field === "reason") {
        setError(info.message);
        setFocusTick((tick) => tick + 1);
      } else {
        setProblem(info.message);
      }
    } finally {
      setPending(false);
    }
  };

  const footer = (
    <>
      <Button type="button" variant="ghost" disabled={pending} onClick={onCancel}>Cancelar</Button>
      <Button type="button" variant="destructive" disabled={pending} onClick={() => void submit()}>
        {pending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Marcar como perdida
      </Button>
    </>
  );

  return (
    <CrmDialog
      open={open}
      onOpenChange={(next) => (next || pending ? undefined : onCancel())}
      title={`Marcar “${title}” como perdida`}
      description="O motivo ajuda a entender por que as vendas não fecham. A oportunidade vai para a etapa de perda."
      footer={footer}
    >
      <form noValidate className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem}</p> : null}
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-foreground">Motivos comuns</legend>
          <div className="flex flex-wrap gap-2">
            {COMMON_REASONS.map((common) => (
              <Button
                key={common}
                type="button"
                size="sm"
                variant={reason.trim() === common ? "default" : "outline"}
                aria-pressed={reason.trim() === common}
                onClick={() => {
                  setReason(common);
                  setError(null);
                }}
              >
                {common}
              </Button>
            ))}
          </div>
        </fieldset>
        <div className="space-y-1">
          <Field label="Motivo da perda" id={fieldId}>
            <Textarea
              ref={fieldRef}
              id={fieldId}
              value={reason}
              rows={3}
              maxLength={CRM_FORM_LIMITS.maxReason}
              aria-invalid={error ? true : undefined}
              aria-describedby={describedBy(helpId, error && errorId)}
              onChange={(event) => {
                setReason(event.target.value);
                if (error) setError(null);
              }}
            />
          </Field>
          <p id={helpId} className="text-xs text-muted-foreground">Obrigatório. Escreva com suas palavras ou escolha um motivo comum.</p>
          <FieldError id={errorId} message={error ?? undefined} />
        </div>
      </form>
    </CrmDialog>
  );
}
