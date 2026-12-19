import { useRef, useState } from "react";

import { createIdempotencyKeeper } from "@/lib/idempotency";

import { posErrorInfo, type ShiftDetail } from "./api";
import { formatSignedCents, METHOD_LABEL } from "./format";
import { useAcceptDivergence } from "./hooks";
import { ReasonDialog } from "./ReasonDialog";

export interface AcceptDivergenceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  detail: ShiftDetail;
  onDone: () => void;
}

/**
 * F5-D7 (ADR-0008 §2.3) — aceitar a divergência do fechamento vigente: só `pos.approve`, motivo e a prévia (`previewHash`). É
 * um evento (`divergencia_aceita`): o estado do turno e os números não mudam. Para corrigir números, reabra e feche de novo.
 */
export function AcceptDivergenceDialog({ open, onOpenChange, detail, onDone }: AcceptDivergenceDialogProps) {
  const mutation = useAcceptDivergence(detail.shift.id);
  const keys = useRef(createIdempotencyKeeper("divergencia")).current;
  const [error, setError] = useState<string | null>(null);
  const divergent = (detail.closing?.lines ?? []).filter((line) => line.differenceCents !== 0);
  return (
    <ReasonDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Aceitar a divergência"
      description="A diferença do fechamento fica aceita por quem aprova."
      confirmLabel="Aceitar a divergência"
      busy={mutation.isPending}
      error={error}
      blockedReason={detail.acceptDivergencePreviewHash ? null : "Não há divergência para aceitar neste turno."}
      onConfirm={(reason) => {
        if (!detail.acceptDivergencePreviewHash) return;
        setError(null);
        mutation.mutate(
          { idempotencyKey: keys.keyFor(`${detail.shift.id}:${detail.acceptDivergencePreviewHash}:${reason}`), previewHash: detail.acceptDivergencePreviewHash, reason },
          { onSuccess: () => { keys.reset(); onDone(); }, onError: (failure) => setError(posErrorInfo(failure).message) },
        );
      }}
    >
      <div className="space-y-1 rounded-md bg-muted p-3">
        <p>O estado do turno e os números não mudam: fica registrado quem aceitou e o motivo.</p>
        {divergent.length > 0 ? (
          <ul aria-label="Formas com diferença" className="text-xs">
            {divergent.map((line) => <li key={line.method}>{`${METHOD_LABEL[line.method]}: ${formatSignedCents(line.differenceCents)}${line.justification ? ` — ${line.justification}` : ""}`}</li>)}
          </ul>
        ) : null}
      </div>
    </ReasonDialog>
  );
}
