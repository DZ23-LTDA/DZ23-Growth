import { useRef, useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { posErrorInfo, type ShiftDetail } from "./api";
import { formatDateTimeBR } from "./format";
import { useReopenShift } from "./hooks";
import { ReasonDialog } from "./ReasonDialog";

export interface ReopenDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  detail: ShiftDetail;
  onDone: () => void;
}

/**
 * F5-D7 (ADR-0008 §2.4) — reabrir o ÚLTIMO turno do terminal: só `pos.approve`, motivo e a prévia de reabrir (`previewHash`).
 * O fechamento anterior nunca é apagado: fica no histórico e o próximo fechamento ganha o número seguinte. Turno que não é o
 * último → `409 POS_SHIFT_REOPEN_NOT_LATEST` (a mensagem do servidor aparece aqui).
 */
export function ReopenDialog({ open, onOpenChange, detail, onDone }: ReopenDialogProps) {
  const companyZone = useCompanyZone();
  const mutation = useReopenShift(detail.shift.id);
  const keys = useRef(createIdempotencyKeeper("reabrir")).current;
  const [error, setError] = useState<string | null>(null);
  const closingSeq = detail.closing?.closingSeq ?? detail.shift.closingSeq;
  return (
    <ReasonDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Reabrir o turno"
      description="Para corrigir a contagem: o turno volta a aberto e você fecha de novo."
      confirmLabel="Reabrir o turno"
      busy={mutation.isPending}
      error={error}
      blockedReason={detail.reopenPreviewHash ? null : "Este turno não pode ser reaberto agora. Atualize a tela."}
      onConfirm={(reason) => {
        if (!detail.reopenPreviewHash) return;
        setError(null);
        mutation.mutate(
          { idempotencyKey: keys.keyFor(`${detail.shift.id}:${detail.reopenPreviewHash}:${reason}`), previewHash: detail.reopenPreviewHash, reason },
          { onSuccess: () => { keys.reset(); onDone(); }, onError: (failure) => setError(posErrorInfo(failure).message) },
        );
      }}
    >
      <div className="rounded-md bg-muted p-3">
        <p>{`O fechamento ${closingSeq} deixa de valer, mas continua no histórico do turno (fechado em ${formatDateTimeBR(detail.shift.closedAt, companyZone)}).`}</p>
        <p>Para desfazer, feche o turno de novo: o novo fechamento ganha o número seguinte.</p>
      </div>
    </ReasonDialog>
  );
}
