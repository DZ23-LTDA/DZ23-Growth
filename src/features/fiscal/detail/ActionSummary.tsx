import { FiscalEnvironmentSeal } from "../FiscalStatusBadge";
import { brl } from "../format";

import type { FiscalDocument } from "../api";

export interface ActionSummaryProps {
  /** O que vai acontecer, em uma frase ("Cancelar a NF-e nº 123 · série 1"). */
  action: string;
  document: Pick<FiscalDocument, "environment" | "totals">;
  recipientName: string;
  establishmentName: string;
}

/**
 * Resumo que todo diálogo de ação fiscal mostra antes de pedir a confirmação: a ação, o valor da nota, o destinatário e o
 * estabelecimento. O valor é o que o servidor guardou na nota; a tela só o escreve em reais.
 */
export function ActionSummary({ action, document, recipientName, establishmentName }: ActionSummaryProps) {
  return (
    <div role="group" aria-label="Resumo da ação" className="space-y-2 rounded-md border border-border p-3 text-sm">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">Ação</dt>
        <dd className="break-words font-medium">{action}</dd>
        <dt className="text-muted-foreground">Valor da nota</dt>
        <dd className="tabular-nums">{brl(document.totals.documentCents)}</dd>
        <dt className="text-muted-foreground">Destinatário</dt>
        <dd className="break-words">{recipientName}</dd>
        <dt className="text-muted-foreground">Estabelecimento</dt>
        <dd className="break-words">{establishmentName}</dd>
      </dl>
      <FiscalEnvironmentSeal environment={document.environment} />
    </div>
  );
}
