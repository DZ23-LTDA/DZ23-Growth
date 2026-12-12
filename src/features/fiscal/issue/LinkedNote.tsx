import { Link } from "react-router";

import { cn } from "@/lib/utils";

import type { IssueStatus, IssuedDocument } from "./api";
import { IssueSeal } from "./IssueSeal";
import { STATUS_LABEL, STATUS_TONE, documentPath, noteTitle, type StatusTone } from "./issue-labels";

const TONE_CLASS: Record<StatusTone, string> = {
  ok: "border-success/40 bg-success/10",
  wait: "border-warning/40 bg-warning/10",
  bad: "border-danger/40 bg-danger/10",
  neutral: "border-border bg-muted",
};

/** Situação da nota com cor E texto (nunca só a cor). */
export function IssueStatusPill({ status }: { status: IssueStatus }) {
  return (
    <span className={cn("inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium text-foreground", TONE_CLASS[STATUS_TONE[status]])}>
      {STATUS_LABEL[status]}
    </span>
  );
}

/** A nota ligada à operação: modelo, número, situação, selo do ambiente e o caminho para abri-la. */
export function LinkedNote({ document }: { document: IssuedDocument }) {
  return (
    <div role="group" aria-label="Nota fiscal ligada" className="space-y-1.5 rounded-md border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{noteTitle(document.type, document.number, document.series)}</span>
        <IssueStatusPill status={document.status} />
        {document.environment !== "producao" ? <IssueSeal environment={document.environment} /> : null}
      </div>
      {document.status === "rejeitada" && document.rejection ? <p className="break-words text-danger">{document.rejection.message}</p> : null}
      <Link to={documentPath(document.id)} className="inline-block font-medium text-foreground underline underline-offset-2">
        Abrir a nota
      </Link>
    </div>
  );
}