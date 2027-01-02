import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { makeIdempotencyKey } from "@/lib/idempotency";

import type { FiscalDocument } from "../api";
import { brl, dateBr } from "../format";
import { useFiscalModels } from "../hooks";
import { TransportIssueProgress } from "../transport/IssueTransportDialog";
import { SummaryRow, TransportProblemAlert } from "../transport/shared";

import { dceErrorInfo, type DcePreview } from "./api";
import { useDcePreview, useIssueDce } from "./hooks";
import type { TransportErrorInfo } from "../transport/api";

export interface DcePreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  declarationId: string;
  establishmentId: string;
}

/**
 * F4-M8b — prévia e confirmação da emissão da DC-e. Tudo vem do servidor: o total, os pontos do leiaute (com a fonte), o aviso de que a
 * DC-e não substitui a nota fiscal e o credenciamento do papel de quem assina. Sem credenciamento confirmado (ou com erro de regra) a
 * emissão não é oferecida: a tela mostra o passo a passo. A confirmação manda só o `previewHash` e a chave de idempotência; a chave nasce
 * com a prévia (clique duplo, rede que caiu) e a prévia nova tem chave nova. Prévia vencida refaz e pede a confirmação de novo.
 */
export function DcePreviewDialog({ open, onOpenChange, declarationId, establishmentId }: DcePreviewDialogProps) {
  const [nonce, setNonce] = useState(0);
  const [issued, setIssued] = useState<FiscalDocument | null>(null);
  const models = useFiscalModels();
  if (!open) return null;
  const simulated = models.data?.provider.simulated === true;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Emitir DC-e</DialogTitle>
          <DialogDescription>Confira a declaração. Nada é enviado até você confirmar.</DialogDescription>
        </DialogHeader>
        {simulated ? <p className="rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs font-medium text-foreground">Simulação — sem valor fiscal</p> : null}
        <PreviewBody key={nonce} declarationId={declarationId} establishmentId={establishmentId} nonce={nonce} issued={issued} onClose={() => onOpenChange(false)} onRefresh={() => setNonce((value) => value + 1)} onIssued={setIssued} />
      </DialogContent>
    </Dialog>
  );
}

interface BodyProps {
  declarationId: string;
  establishmentId: string;
  nonce: number;
  issued: FiscalDocument | null;
  onClose: () => void;
  onRefresh: () => void;
  onIssued: (document: FiscalDocument) => void;
}

function PreviewBody({ declarationId, establishmentId, nonce, issued, onClose, onRefresh, onIssued }: BodyProps) {
  const preview = useDcePreview(declarationId, nonce);
  const issue = useIssueDce();
  // A chave nasce com a prévia e vale para toda tentativa dela; prévia nova (`nonce` novo, componente novo) = chave nova.
  const keyRef = useRef(makeIdempotencyKey("emitir-dce"));
  const busyRef = useRef(false);
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);

  const confirm = async (data: DcePreview) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    try {
      onIssued(await issue.mutateAsync({ declarationId, establishmentId, previewHash: data.previewHash, idempotencyKey: keyRef.current }));
    } catch (error) {
      setProblem(dceErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  if (issued) {
    return (
      <>
        <TransportIssueProgress initial={issued} />
        <DialogFooter><Button type="button" variant="outline" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  if (preview.isPending) return <p role="status" className="text-sm text-muted-foreground">Montando a prévia no servidor…</p>;

  if (preview.isError) {
    const info = dceErrorInfo(preview.error);
    return (
      <>
        <TransportProblemAlert info={info} />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          {info.serverCode === null || info.uncertain ? <Button type="button" onClick={() => void preview.refetch()}>Tentar de novo</Button> : null}
        </DialogFooter>
      </>
    );
  }

  const data = preview.data;
  const credentialed = data.role.credentialed === true;
  return (
    <>
      <div className="space-y-4 text-sm">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          <SummaryRow label="Remetente">{data.sender.name} <span className="tabular-nums text-muted-foreground">{data.sender.document}</span></SummaryRow>
          <SummaryRow label="Destinatário">{data.recipient.name} <span className="tabular-nums text-muted-foreground">{data.recipient.document}</span></SummaryRow>
          <SummaryRow label="Data do fato">{dateBr(data.factDate)}</SummaryRow>
        </dl>
        <ul aria-label="Itens da declaração" className="divide-y divide-border rounded-md border border-border">
          {data.items.map((item) => (
            <li key={item.nItem} className="break-words p-2">{`${item.nItem}. ${item.description} · ${item.quantityDec} × ${brl(item.unitValueCents)} = ${brl(item.valueCents)}`}</li>
          ))}
        </ul>
        <p className="font-semibold tabular-nums">Total declarado: {brl(data.totalCents)}</p>
        {(data.warnings ?? []).length > 0 ? (
          <ul aria-label="Avisos" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3">
            {(data.warnings ?? []).map((warning) => <li key={warning}>{warning}</li>)}
          </ul>
        ) : null}
        {data.issues.length > 0 ? (
          <ul aria-label="Pontos da regra" className="space-y-2">
            {data.issues.map((issueItem, index) => (
              <li key={`${issueItem.code}-${issueItem.field}-${index}`} className={`space-y-0.5 rounded-md border p-3 ${issueItem.severity === "erro" ? "border-danger/40 bg-danger/5" : "border-warning/40 bg-warning/10"}`}>
                <p className="font-medium">{issueItem.severity === "erro" ? "Erro" : "Aviso"}</p>
                <p className="break-words">{issueItem.message}</p>
                <p className="break-words text-xs text-muted-foreground">Fonte: {issueItem.source}</p>
              </li>
            ))}
          </ul>
        ) : null}
        {!credentialed && data.role.emitterUnavailable === true ? (
          // FIX-O16: o emissor não respondeu agora — não é credenciamento pendente.
          <section aria-labelledby="dce-emissor-indisponivel" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3">
            <h3 id="dce-emissor-indisponivel" className="font-semibold">Não foi possível confirmar agora com o emissor</h3>
            <p>O emissor fiscal não respondeu à confirmação do credenciamento da DC-e. Tente de novo em instantes; emitir fica bloqueado até lá e nada foi enviado.</p>
            <Button type="button" size="sm" variant="outline" onClick={() => void preview.refetch()} disabled={preview.isFetching} aria-busy={preview.isFetching}>
              Conferir de novo
            </Button>
          </section>
        ) : null}
        {!credentialed && data.role.emitterUnavailable !== true ? (
          <section aria-labelledby="dce-credenciamento" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3">
            <h3 id="dce-credenciamento" className="font-semibold">Credenciamento da DC-e pendente</h3>
            <p>O emissor ainda não confirmou que esta empresa pode emitir a DC-e neste papel. Emitir fica bloqueado até a confirmação.</p>
            {data.role.step ? <p className="break-words text-muted-foreground">{data.role.step}</p> : null}
          </section>
        ) : null}
        <p role="note" aria-label="A DC-e não é nota fiscal" className="rounded-md border border-border bg-muted/40 p-3">{data.notice}</p>
        {problem ? (
          <TransportProblemAlert info={problem}>
            {problem.stale ? <Button type="button" size="sm" variant="outline" onClick={onRefresh}>Abrir a prévia de novo</Button> : null}
          </TransportProblemAlert>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        {data.canEmit ? (
          <Button type="button" disabled={issue.isPending} aria-busy={issue.isPending} onClick={() => void confirm(data)}>
            {issue.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Confirmar e emitir
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}
