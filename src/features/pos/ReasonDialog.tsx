import { useId, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

export const REASON_MIN = 10;
export const REASON_MAX = 500;

export interface ReasonDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  /** Resumo do que muda (da prévia do servidor), se dá para desfazer e como. */
  children?: ReactNode;
  confirmLabel: string;
  destructive?: boolean;
  busy: boolean;
  error: string | null;
  /** Bloqueio vindo da prévia (por exemplo, sem o hash). */
  blockedReason?: string | null;
  /** A prévia do servidor ainda não chegou (G-08): o botão espera desabilitado, sem clique morto. */
  waiting?: boolean;
  onConfirm: (reason: string) => void;
}

/**
 * F5-D7 — confirmação vinculada (regra 6): resumo do que muda, motivo de 10 a 500 caracteres e o botão que manda a prévia
 * (`previewHash`) ao servidor. Usado por reabrir, aceitar divergência, forçar fechamento e estornar.
 */
export function ReasonDialog({ open, onOpenChange, title, description, children, confirmLabel, destructive, busy, error, blockedReason, waiting = false, onConfirm }: ReasonDialogProps) {
  const [reason, setReason] = useState("");
  const id = useId();
  const length = reason.trim().length;
  const valid = length >= REASON_MIN && length <= REASON_MAX;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {children}
          <div className="space-y-1">
            <label htmlFor={`${id}-motivo`} className="font-medium">Motivo</label>
            <Textarea id={`${id}-motivo`} rows={3} maxLength={REASON_MAX} value={reason} onChange={(event) => setReason(event.target.value)} aria-describedby={`${id}-ajuda`} />
            <p id={`${id}-ajuda`} className="text-xs text-muted-foreground">De 10 a 500 caracteres. Fica registrado na trilha de auditoria.</p>
          </div>
          {blockedReason ? <p role="alert" className="text-destructive">{blockedReason}</p> : null}
          {error ? <p role="alert" className="text-destructive">{error}</p> : null}
        </div>
        <DialogFooter className="gap-2">
          <Button type="button" variant="ghost" className="h-11" onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" className="h-11" variant={destructive ? "destructive" : "default"} disabled={!valid || busy || waiting || Boolean(blockedReason)} aria-busy={busy}
            onClick={() => onConfirm(reason.trim())}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
