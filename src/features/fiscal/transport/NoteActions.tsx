import { Ban } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import type { FiscalDocument } from "../api";
import { CancelDialog } from "../detail/CancelDialog";
import { useCancellationDeadline, useModelActions } from "../detail/hooks";
import { noteHeading, remainingText } from "../detail/labels";
import { FiscalEnvironmentSeal, FiscalStatusBadge } from "../FiscalStatusBadge";
import { shortReason } from "../format";
import { documentPath } from "../issue/issue-labels";

/** A nota ligada à operação: modelo e número, estado do servidor, selo do ambiente, motivo da recusa e o caminho para abri-la. */
export function NoteLine({ document }: { document: FiscalDocument }) {
  const heading = noteHeading(document.type, document.number, document.series);
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <FiscalStatusBadge status={document.status} />
        <FiscalEnvironmentSeal environment={document.environment} />
        <Link to={documentPath(document.id)} aria-label={`Abrir a nota ${heading}`} className="font-medium underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {heading}
        </Link>
      </div>
      {document.rejection ? <p className="break-words text-xs text-muted-foreground">{shortReason(document.rejection.message)}</p> : null}
    </div>
  );
}

/**
 * Cancelar a nota, só quando o servidor oferece para o modelo no emissor atual (`actions.cancel`), a nota está autorizada, a
 * pessoa pode cancelar e o prazo conferido ainda vale. O prazo restante é do servidor; o diálogo mostra consequências e pede a
 * justificativa. `buttonLabel`: "Cancelar CT-e" ou "Cancelar MDF-e".
 */
export function CancelNoteAction({ document, buttonLabel }: { document: FiscalDocument; buttonLabel: string }) {
  const { can } = useAccess();
  const [open, setOpen] = useState(false);
  const authorized = document.status === "autorizada";
  const allowed = can("fiscal", "delete") && authorized;
  const actions = useModelActions(document.type, document.establishmentId, allowed);
  const deadline = useCancellationDeadline(document.id, allowed);

  if (!allowed || actions.data?.cancel !== true) return null;
  if (deadline.data?.allowed === false) return <p className="text-xs text-muted-foreground">{deadline.data.reason ?? "Esta nota não pode ser cancelada agora."}</p>;
  return (
    <div className="space-y-1">
      <Button type="button" size="sm" variant="destructive" onClick={() => setOpen(true)}>
        <Ban aria-hidden="true" />
        {buttonLabel}
      </Button>
      {deadline.data ? (
        <p className="text-xs text-muted-foreground">
          {deadline.data.deadline ? `Prazo para cancelar: ${remainingText(deadline.data.deadline, Date.now())}` : deadline.data.deadlineNote ?? "O DZ23 não tem um prazo conferido para este modelo; o emissor decide."}
        </p>
      ) : null}
      <CancelDialog open={open} onOpenChange={setOpen} document={document} recipientName="Tomador do serviço" establishmentName="Estabelecimento da nota" />
    </div>
  );
}
