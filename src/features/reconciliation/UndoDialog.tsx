import { errorMessage, type ReconciliationLine, type TrailEntry } from "./api";
import { undoEffects } from "./explain";
import { formatDateBr, formatSignedCents } from "./format";
import { useUndoMutation } from "./hooks";
import { ReasonDialog } from "./ReasonDialog";

export interface UndoDialogProps {
  line: ReconciliationLine;
  entry: TrailEntry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUndone?: () => void;
}

/** "Desfazer" com motivo obrigatório (5 a 500 letras). Diz o que vai ser desfeito antes de confirmar. */
export function UndoDialog({ line, entry, open, onOpenChange, onUndone }: UndoDialogProps) {
  const mutation = useUndoMutation();
  const effects = undoEffects(entry.kind, entry.items.length);
  return (
    <ReasonDialog
      open={open}
      onOpenChange={(next) => { if (!next) mutation.reset(); onOpenChange(next); }}
      title="Desfazer conciliação"
      description={
        <>
          <p>
            Linha de {formatDateBr(line.postedOn)}: <strong className="text-foreground">{line.description}</strong>, {formatSignedCents(line.amountCents)}.
          </p>
          <p className="font-medium text-foreground">O que vai ser desfeito</p>
          <ul className="list-disc space-y-1 pl-5">
            {effects.map((effect) => (<li key={effect}>{effect}</li>))}
          </ul>
        </>
      }
      reasonLabel="Motivo de desfazer"
      minLength={5}
      confirmLabel="Desfazer conciliação"
      pendingLabel="Desfazendo…"
      pending={mutation.isPending}
      destructive
      error={mutation.isError ? errorMessage(mutation.error) : null}
      onSubmit={(reason) => mutation.mutate({ id: entry.id, reason }, { onSuccess: () => { onOpenChange(false); onUndone?.(); } })}
    />
  );
}
