import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { ActionSummary } from "./ActionSummary";
import { detailErrorInfo, type DetailErrorInfo, type SendResult } from "./api";
import { useSendEmail } from "./hooks";
import { DELIVERY_KIND_LABEL, DELIVERY_OUTCOME_LABEL, noteHeading } from "./labels";

import type { FiscalDocument } from "../api";

export interface SendEmailDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  document: FiscalDocument;
  recipientName: string;
  establishmentName: string;
}

type Recipient = "cliente" | "contador";

/**
 * F4-I2 — reenvio da nota autorizada por e-mail ao cliente ou ao contador. O e-mail leva links curtos para o XML e o PDF (sem
 * anexo). A chave de idempotência nasce com a janela: clique duplo e nova tentativa depois de uma falha de rede não mandam
 * dois e-mails.
 */
export function SendEmailDialog({ open, onOpenChange, document, recipientName, establishmentName }: SendEmailDialogProps) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Reenviar por e-mail</DialogTitle>
          <DialogDescription>Escolha quem recebe. Nada é enviado até você confirmar.</DialogDescription>
        </DialogHeader>
        <EmailBody document={document} recipientName={recipientName} establishmentName={establishmentName} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function EmailBody({ document, recipientName, establishmentName, onClose }: Omit<SendEmailDialogProps, "open" | "onOpenChange"> & { onClose: () => void }) {
  const [recipient, setRecipient] = useState<Recipient>("cliente");
  const [to, setTo] = useState("");
  const [problem, setProblem] = useState<DetailErrorInfo | null>(null);
  const [result, setResult] = useState<SendResult | null>(null);
  const [keeper] = useState(() => createIdempotencyKeeper("enviar-nota"));
  const busyRef = useRef(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const send = useSendEmail(document.id);
  const address = recipient === "cliente" ? to.trim() : "";
  const action = `Enviar a ${noteHeading(document.type, document.number, document.series)} por e-mail ${DELIVERY_KIND_LABEL[recipient]}`;

  useEffect(() => {
    if (problem) alertRef.current?.focus();
  }, [problem]);

  const submit = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    try {
      const idempotencyKey = keeper.keyFor(`${recipient}|${address}`);
      setResult(await send.mutateAsync({ recipient, idempotencyKey, ...(address ? { to: address } : {}) }));
    } catch (error) {
      setProblem(detailErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  if (result) {
    const { delivery } = result;
    const kind = DELIVERY_KIND_LABEL[delivery.recipientKind];
    return (
      <>
        <p role="status" className="rounded-md border border-border bg-muted/40 p-3 text-sm">
          {delivery.outcome === "enviado"
            ? `E-mail enviado ${kind} (${delivery.recipient}).`
            : `${DELIVERY_OUTCOME_LABEL[delivery.outcome]}: e-mail ${kind} (${delivery.recipient}).`}
          {result.replay ? " Este envio já tinha sido feito: nada foi mandado de novo." : ""}
        </p>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  return (
    <>
      <div className="space-y-4 text-sm">
        <ActionSummary action={action} document={document} recipientName={recipientName} establishmentName={establishmentName} />
        <fieldset className="space-y-2">
          <legend className="font-medium">Enviar para</legend>
          {(["cliente", "contador"] as const).map((kind) => (
            <label key={kind} className="flex cursor-pointer items-center gap-2">
              <input type="radio" name="destinatario-do-envio" className="size-4 accent-primary" checked={recipient === kind} onChange={() => setRecipient(kind)} />
              {kind === "cliente" ? "Cliente" : "Contador"}
            </label>
          ))}
        </fieldset>
        {recipient === "cliente" ? (
          <Field label="E-mail do cliente (opcional: sem ele, usamos o do cadastro)">
            <Input type="email" value={to} autoComplete="off" maxLength={320} onChange={(event) => setTo(event.target.value)} />
          </Field>
        ) : (
          <p className="text-muted-foreground">O e-mail do contador vem da configuração do estabelecimento.</p>
        )}
        <p className="rounded-md border border-border bg-muted/40 p-3">
          O e-mail leva links curtos para o XML e o PDF da nota. Depois de enviado, não dá para desfazer o envio.
        </p>
        {problem ? (
          <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <p className="font-medium">{problem.message}</p>
            {problem.uncertain ? <p className="text-foreground">Não deu para confirmar se o e-mail saiu. Tentar de novo é seguro: a chave é a mesma e ele não vai duas vezes.</p> : null}
          </div>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Button type="button" disabled={send.isPending} aria-busy={send.isPending} onClick={() => void submit()}>
          {send.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Enviar e-mail
        </Button>
      </DialogFooter>
    </>
  );
}
