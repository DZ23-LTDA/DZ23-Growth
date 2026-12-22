import { useRef, useState } from "react";

import { createIdempotencyKeeper } from "@/lib/idempotency";

import { posErrorInfo, type ClosingPreview, type Closing, type InformedLine } from "./api";
import { GuardSummary } from "./GuardSummary";
import { useForceClose } from "./hooks";
import { ReasonDialog } from "./ReasonDialog";

export interface ForceCloseDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preview: ClosingPreview;
  informed: InformedLine[];
  onDone: (closing: Closing) => void;
  /** G-02: a guarda/prévia mudou no servidor (409 de prévia velha ou pendência nova): o pai refaz a prévia. */
  onStale: () => void;
}

const STALE_CODES: ReadonlySet<string> = new Set(["POS_SHIFT_PREVIEW_STALE", "POS_SHIFT_HAS_PENDING_SYNC", "POS_SHIFT_HAS_OPEN_CARD_CHARGES"]);

/**
 * F5-D7 (ADR-0008 §2.9) — forçar o fechamento quando a guarda de pendência offline recusa: só `pos.approve`, motivo e a prévia
 * de forçar (`forceClosePreviewHash`, que inclui o que a guarda acusou). A venda que chegar depois entra como "venda após o
 * fechamento" (`late_sync`) sem mudar este fechamento.
 */
export function ForceCloseDialog({ open, onOpenChange, preview, informed, onDone, onStale }: ForceCloseDialogProps) {
  const mutation = useForceClose(preview.shift.id);
  const keys = useRef(createIdempotencyKeeper("forcar")).current;
  const [error, setError] = useState<string | null>(null);
  return (
    <ReasonDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Forçar fechamento"
      description="Fecha o turno mesmo com aparelho com vendas sem enviar."
      confirmLabel="Forçar fechamento"
      destructive
      busy={mutation.isPending}
      error={error}
      onConfirm={(reason) => {
        setError(null);
        mutation.mutate(
          { idempotencyKey: keys.keyFor(`${preview.forceClosePreviewHash}:${reason}:${JSON.stringify(informed)}`), previewHash: preview.forceClosePreviewHash, reason, informed },
          {
            onSuccess: (result) => { keys.reset(); onDone(result.closing); },
            onError: (failure) => {
              const info = posErrorInfo(failure);
              if (info.serverCode && STALE_CODES.has(info.serverCode)) {
                // A mesma chave e o mesmo hash dariam o mesmo 409: descarta a chave e pede a prévia nova ao pai.
                keys.reset();
                onStale();
                return;
              }
              setError(info.message);
            },
          },
        );
      }}
    >
      {preview.guard.devices.length > 0 ? <GuardSummary devices={preview.guard.devices} /> : null}
      {preview.guard.cards ? (
        <p className="text-sm">{`Cobranças de cartão sem solução: ${preview.guard.cards.approvedWithoutSale} aprovada(s) sem venda, ${preview.guard.cards.pendente} pendente(s), ${preview.guard.cards.incerta} incerta(s). Elas ficam registradas no fechamento forçado.`}</p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        A venda que chegar depois entra no turno como venda após o fechamento, sem mudar os números deste fechamento. Para corrigir,
        quem aprova reabre o turno e fecha de novo.
      </p>
    </ReasonDialog>
  );
}
