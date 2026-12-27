import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useEstablishmentZone } from "../establishment-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { ActionSummary } from "./ActionSummary";
import { detailErrorInfo, type CancelResult, type CancellationPreview, type DetailErrorInfo } from "./api";
import { useCancelDocument, useCancellationDialogPreview } from "./hooks";
import { dateTimeBr, noteHeading, remainingText } from "./labels";

import { STATUS_PRESENTATION } from "../status-presentation";

import type { FiscalDocument, FiscalStatus } from "../api";

/** Limites da justificativa do evento de cancelamento (leiaute: 15 a 255 caracteres). O servidor confere de novo. */
const JUSTIFICATION_MIN = 15;
const JUSTIFICATION_MAX = 255;

export interface CancelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  document: FiscalDocument;
  recipientName: string;
  establishmentName: string;
}

/**
 * F4-I2 — cancelamento da nota. Mostra a prévia do servidor (ação, valor, destinatário, estabelecimento, prazo legal e
 * consequências), pede a justificativa e manda o `previewHash` na confirmação. A chave de idempotência nasce quando a janela
 * abre e é a mesma em toda tentativa do mesmo texto (clique duplo, rede que caiu); prévia nova = chave nova.
 */
export function CancelDialog({ open, onOpenChange, document, recipientName, establishmentName }: CancelDialogProps) {
  const [nonce, setNonce] = useState(0);
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Cancelar nota fiscal</DialogTitle>
          <DialogDescription>Confira o resumo. Nada é enviado até você confirmar.</DialogDescription>
        </DialogHeader>
        <CancelBody
          key={nonce}
          nonce={nonce}
          document={document}
          recipientName={recipientName}
          establishmentName={establishmentName}
          onClose={() => onOpenChange(false)}
          onRefreshPreview={() => setNonce((value) => value + 1)}
        />
      </DialogContent>
    </Dialog>
  );
}

interface BodyProps {
  nonce: number;
  document: FiscalDocument;
  recipientName: string;
  establishmentName: string;
  onClose: () => void;
  onRefreshPreview: () => void;
}

function CancelBody({ nonce, document, recipientName, establishmentName, onClose, onRefreshPreview }: BodyProps) {
  const preview = useCancellationDialogPreview(document.id, nonce);
  const cancel = useCancelDocument(document.id);
  const [keeper] = useState(() => createIdempotencyKeeper("cancelar-nota"));
  const busyRef = useRef(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const [justification, setJustification] = useState("");
  const [problem, setProblem] = useState<DetailErrorInfo | null>(null);
  const [result, setResult] = useState<CancelResult | null>(null);
  const action = `Cancelar a ${noteHeading(document.type, document.number, document.series)}`;

  useEffect(() => {
    if (problem) alertRef.current?.focus();
  }, [problem]);

  const confirm = async (data: CancellationPreview) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    const text = justification.trim();
    try {
      setResult(await cancel.mutateAsync({ justification: text, previewHash: data.previewHash, idempotencyKey: keeper.keyFor(`${data.previewHash}|${text}`) }));
    } catch (error) {
      setProblem(detailErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  if (result) {
    return (
      <>
        <p role="status" className="rounded-md border border-border bg-muted/40 p-3 text-sm">{result.cancellationAlreadyRequested ? "Já existe um pedido de cancelamento desta nota em conferência com a autoridade. Nada novo foi enviado. O DZ23 atualiza a nota sozinho quando ela confirmar." : resultMessage(result.status)}</p>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  if (preview.isPending) return <p role="status" className="text-sm text-muted-foreground">Consultando o prazo e as consequências no servidor…</p>;

  if (preview.isError) {
    const info = detailErrorInfo(preview.error);
    return (
      <>
        <div role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm font-medium text-danger">{info.message}</div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          <Button type="button" onClick={() => void preview.refetch()}>Tentar de novo</Button>
        </DialogFooter>
      </>
    );
  }

  const data = preview.data;
  const length = justification.trim().length;
  const valid = length >= JUSTIFICATION_MIN && length <= JUSTIFICATION_MAX;

  return (
    <>
      <div className="space-y-4 text-sm">
        <ActionSummary action={action} document={document} recipientName={recipientName} establishmentName={establishmentName} />
        <Deadline data={data} document={document} />
        {data.consequences.length > 0 ? (
          <ul aria-label="Consequências do cancelamento" className="list-disc space-y-1 pl-5">
            {data.consequences.map((line) => <li key={line}>{line}</li>)}
          </ul>
        ) : null}
        {data.allowed ? (
          <>
            {data.reversibility ? <p className="rounded-md border border-border bg-muted/40 p-3">{data.reversibility}</p> : null}
            <Field label={`Justificativa do cancelamento (de ${JUSTIFICATION_MIN} a ${JUSTIFICATION_MAX} caracteres)`}>
              <Textarea
                value={justification}
                maxLength={JUSTIFICATION_MAX}
                rows={3}
                aria-describedby="cancelamento-contagem"
                onChange={(event) => setJustification(event.target.value)}
              />
            </Field>
            <p id="cancelamento-contagem" className="text-xs text-muted-foreground">{length} de {JUSTIFICATION_MAX} caracteres</p>
          </>
        ) : (
          <p className="rounded-md border border-warning/40 bg-warning/10 p-3">{data.reason ?? "Esta nota não pode ser cancelada agora."}</p>
        )}
        {problem ? (
          <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <p className="font-medium">{problem.message}</p>
            {problem.uncertain ? <p className="text-foreground">Não deu para confirmar se o pedido chegou. Tentar de novo é seguro: a chave é a mesma.</p> : null}
            {problem.stale ? <Button type="button" size="sm" variant="outline" onClick={onRefreshPreview}>Ver a prévia de novo</Button> : null}
          </div>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        {data.allowed ? (
          <Button type="button" variant="destructive" disabled={!valid || cancel.isPending} aria-busy={cancel.isPending} onClick={() => void confirm(data)}>
            {cancel.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Confirmar cancelamento
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}

/**
 * O que a tela diz depois do pedido: só afirma "cancelada" quando o servidor devolveu a nota cancelada. Em qualquer outro
 * estado mostra o estado verdadeiro devolvido (autorizada = a autoridade não cancelou; incerta = ainda consultando).
 */
function resultMessage(status: FiscalStatus): string {
  if (status === "cancelada") return "A nota foi cancelada.";
  if (status === "cancelamento_pendente") {
    return "Cancelamento em andamento. O DZ23 confirma com a autoridade e atualiza a nota sozinho; você não precisa pedir de novo.";
  }
  const label = STATUS_PRESENTATION[status].label;
  if (status === "autorizada") return `O cancelamento não foi concluído: a nota continua ${label}. Confira o histórico da nota para ver o motivo.`;
  return `A nota não foi cancelada. Situação atual: ${label}. Confira o histórico da nota antes de tentar de novo.`;
}

function Deadline({ data, document }: { data: CancellationPreview; document: CancelDialogProps["document"] }) {
  const noteZone = useEstablishmentZone(document);
  if (data.deadline) {
    return (
      <div className="space-y-0.5">
        <p className="font-medium">Prazo para cancelar: até {dateTimeBr(data.deadline, noteZone)} ({remainingText(data.deadline, Date.now())})</p>
        <p className="text-xs text-muted-foreground">Fonte: {data.deadlineSource}</p>
      </div>
    );
  }
  return (
    <div className="space-y-0.5">
      {data.deadlineNote ? <p>{data.deadlineNote}</p> : <p>O DZ23 não tem um prazo conferido para este modelo; o emissor decide.</p>}
      <p className="text-xs text-muted-foreground">Fonte: {data.deadlineSource}</p>
    </div>
  );
}
