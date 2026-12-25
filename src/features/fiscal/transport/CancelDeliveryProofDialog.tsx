import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";

import { useEstablishmentZone } from "../establishment-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect } from "@/features/catalog/fields";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import type { FiscalDocument } from "../api";
import type { FiscalTimelineEvent } from "../detail/api";
import { useFiscalDocumentDetail } from "../detail/hooks";
import { dateTimeBr, noteHeading } from "../detail/labels";

import { transportErrorInfo, type DeliveryProofResult, type TransportErrorInfo } from "./api";
import { outcomeText } from "./event-flow";
import { useCancelDeliveryProof } from "./hooks";
import { TransportProblemAlert } from "./shared";

export interface CancelDeliveryProofDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** CT-e ou CT-e Simplificado autorizado com comprovante de entrega registrado. */
  document: FiscalDocument;
}

/** Comprovantes registrados (com protocolo) que ainda não tiveram o cancelamento registrado, pela linha do tempo do servidor. */
function activeDeliveryProofs(timeline: readonly FiscalTimelineEvent[]): FiscalTimelineEvent[] {
  const registered = (kind: FiscalTimelineEvent["kind"]) => timeline.filter((event) => event.kind === kind && event.result === "registrado" && event.protocol);
  const cancelled = registered("cancelamento_comprovante_entrega").length;
  // Cada cancelamento registrado anula o comprovante mais antigo ainda ativo (o servidor recusa cancelar o que já foi cancelado).
  return registered("comprovante_entrega").sort((a, b) => a.sequence - b.sequence).slice(cancelled);
}

/**
 * FIX-O9 (g) — cancelar o comprovante de entrega do CT-e (evento 110181, `POST /api/fiscal/v2/documents/:id/delivery-proof/cancel`).
 * A pessoa escolhe o comprovante registrado (protocolo e data, da linha do tempo do servidor); o servidor monta o evento e a
 * autoridade confirma. A chave de idempotência é a mesma para o mesmo comprovante (rede que caiu, clique duplo): nunca dois eventos.
 */
export function CancelDeliveryProofDialog({ open, onOpenChange, document }: CancelDeliveryProofDialogProps) {
  const noteZone = useEstablishmentZone(document);
  const detail = useFiscalDocumentDetail(document.id, open);
  const cancel = useCancelDeliveryProof(document.id);
  const [chosen, setChosen] = useState<string | null>(null);
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);
  const [result, setResult] = useState<DeliveryProofResult | null>(null);
  const [keeper] = useState(() => createIdempotencyKeeper("cancelar-comprovante"));
  const busyRef = useRef(false);
  if (!open) return null;

  const proofs = activeDeliveryProofs(detail.data?.timeline ?? []);
  // Um comprovante ativo só: já vem escolhido. Mais de um: nenhum vem escolhido, a pessoa escolhe (o "ativo" aqui é uma conta
  // pela ordem; quem decide qual cancelar é a pessoa, olhando protocolo e data).
  const protocol = proofs.length === 1 ? proofs[0]!.protocol! : proofs.find((proof) => proof.protocol === chosen)?.protocol ?? null;

  const confirm = async () => {
    if (busyRef.current || !protocol) return;
    busyRef.current = true;
    setProblem(null);
    try {
      setResult(await cancel.mutateAsync({ proofProtocol: protocol, idempotencyKey: keeper.keyFor(protocol) }));
    } catch (error) {
      setProblem(transportErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Cancelar comprovante de entrega</DialogTitle>
          <DialogDescription>{noteHeading(document.type, document.number, document.series)}: o comprovante escolhido deixa de valer. O CT-e continua autorizado.</DialogDescription>
        </DialogHeader>
        {result ? (
          <>
            <div role="status" aria-label="Resultado do cancelamento do comprovante" className="rounded-md border border-border bg-muted/40 p-3 text-sm">
              {outcomeText(result.outcome, {
                done: "Cancelamento do comprovante registrado.",
                rejected: "O cancelamento do comprovante não foi registrado.",
                waiting: "A autoridade ainda não confirmou o cancelamento. O DZ23 consulta de novo sozinho; você não precisa pedir outra vez.",
              })}
            </div>
            <DialogFooter><Button type="button" onClick={() => onOpenChange(false)}>Fechar</Button></DialogFooter>
          </>
        ) : (
          <div className="space-y-3 text-sm">
            {detail.isPending ? <p role="status">Carregando os comprovantes registrados…</p> : null}
            {detail.isError ? <TransportProblemAlert info={transportErrorInfo(detail.error)} /> : null}
            {detail.isSuccess && proofs.length === 0 ? <p>Esta nota não tem comprovante de entrega registrado para cancelar.</p> : null}
            {proofs.length > 1 ? (
              <Field label="Comprovante a cancelar">
                <NativeSelect value={protocol ?? ""} onChange={(event) => setChosen(event.target.value === "" ? null : event.target.value)}>
                  <option value="">Escolha o comprovante…</option>
                  {proofs.map((proof) => <option key={proof.id} value={proof.protocol!}>{`Protocolo ${proof.protocol} · ${dateTimeBr(proof.occurredAt, noteZone)}`}</option>)}
                </NativeSelect>
              </Field>
            ) : null}
            {proofs.length === 1 ? <p>{`Comprovante: protocolo ${proofs[0]!.protocol}, registrado em ${dateTimeBr(proofs[0]!.occurredAt, noteZone)}.`}</p> : null}
            {problem ? <TransportProblemAlert info={problem} /> : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Voltar</Button>
              <Button type="button" variant="destructive" disabled={!protocol || cancel.isPending} aria-busy={cancel.isPending} onClick={() => void confirm()}>
                {cancel.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                Confirmar o cancelamento do comprovante
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
