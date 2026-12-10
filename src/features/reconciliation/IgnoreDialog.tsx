import { errorMessage, type ReconciliationLine } from "./api";
import { formatDateBr, formatSignedCents } from "./format";
import { useIgnoreMutation } from "./hooks";
import { ReasonDialog } from "./ReasonDialog";

export interface IgnoreDialogProps {
  line: ReconciliationLine;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** "Ignorar" a linha do extrato, com motivo (3 a 500 letras). A linha sai de "A conciliar"; dá para desfazer na aba "Ignoradas". */
export function IgnoreDialog({ line, open, onOpenChange }: IgnoreDialogProps) {
  const mutation = useIgnoreMutation();
  return (
    <ReasonDialog
      open={open}
      onOpenChange={(next) => { if (!next) mutation.reset(); onOpenChange(next); }}
      title="Ignorar esta linha"
      description={
        <>
          <p>
            {formatDateBr(line.postedOn)} · <strong className="text-foreground">{line.description}</strong> · {formatSignedCents(line.amountCents)}
          </p>
          <p>Nada é lançado no financeiro. A linha deixa de aparecer em “A conciliar” e fica na aba “Ignoradas”, de onde dá para desfazer.</p>
        </>
      }
      reasonLabel="Motivo de ignorar"
      minLength={3}
      confirmLabel="Ignorar linha"
      pendingLabel="Ignorando…"
      pending={mutation.isPending}
      error={mutation.isError ? errorMessage(mutation.error) : null}
      onSubmit={(reason) => mutation.mutate({ transactionId: line.id, reason }, { onSuccess: () => onOpenChange(false) })}
    />
  );
}
