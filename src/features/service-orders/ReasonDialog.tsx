import { Loader2 } from "lucide-react";
import { useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { serviceOrderErrorInfo } from "./api";
import { ErrorNote } from "./ErrorNote";

export interface ReasonDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  fieldLabel: string;
  confirmLabel: string;
  destructive?: boolean;
  /**
   * O que mais identifica a operação além do motivo (por exemplo, a versão da OS): a chave de repetição muda quando ele muda.
   * G-06: o mesmo motivo numa segunda vez (outra versão) é OUTRA operação, com outra chave.
   */
  fingerprint?: string;
  /** Faz a ação com o motivo e a chave de repetição; lançar = erro mostrado no diálogo. */
  onConfirm: (reason: string, idempotencyKey: string) => Promise<unknown>;
}

/**
 * F5-E5 — pede o motivo (3 a 500 caracteres) antes de uma ação que o histórico da OS guarda (cancelar, voltar para a execução).
 * G-06: cada abertura começa limpa (motivo, erro e chave); a chave só se repete para repetir o MESMO envio (rede que caiu).
 */
export function ReasonDialog(props: ReasonDialogProps) {
  if (!props.open) return null;
  return <ReasonDialogBody {...props} />;
}

function ReasonDialogBody({ onOpenChange, title, description, fieldLabel, confirmLabel, destructive = false, fingerprint = "", onConfirm }: ReasonDialogProps) {
  const [keeper] = useState(() => createIdempotencyKeeper("os-motivo"));
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = reason.trim().length >= 3;

  const close = () => {
    keeper.reset();
    setReason("");
    setProblem(null);
    onOpenChange(false);
  };

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await onConfirm(reason.trim(), keeper.keyFor(`${fingerprint}|${reason.trim()}`));
      close();
    } catch (error) {
      setProblem(serviceOrderErrorInfo(error, "Não foi possível concluir. Tente de novo.").message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) close(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <Field label={fieldLabel}>
          <Input value={reason} maxLength={500} disabled={busy} onChange={(event) => setReason(event.target.value)} />
        </Field>
        {problem ? <ErrorNote>{problem}</ErrorNote> : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>Voltar</Button>
          <Button type="button" variant={destructive ? "destructive" : "default"} disabled={!valid || busy} aria-busy={busy} onClick={() => void submit()}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
