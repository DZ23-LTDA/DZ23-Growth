import { Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { useCompanyZone } from "@/contexts/company-zone";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { brl } from "../format";

import { detailErrorInfo } from "./api";
import { HeldReturnSteps } from "./HeldReturnSteps";
import { dateTimeBr } from "./labels";
import { PreviewSummary } from "./ReturnDialog";
import { useCancelHeldReturn, useHeldReturnPreview, useIssueHeldReturn } from "./returns-hooks";

import type { InstantZone } from "@/lib/instante";
import type { HeldReturn, RelatedReturn } from "./returns-api";

const REASON_MIN = 5;
const REASON_MAX = 500;

interface HeldReturnsProps {
  documentId: string;
  returns: readonly RelatedReturn[];
  canIssue: boolean;
  canUndo: boolean;
  timeZone?: InstantZone;
}

/** R27 — devoluções desta nota que já entraram no DZ23 e esperam a nota: o que foi feito, o que falta, emitir ou desfazer. */
export function HeldReturns({ documentId, returns, canIssue, canUndo, timeZone }: HeldReturnsProps) {
  const [open, setOpen] = useState<{ held: HeldReturn; action: "emitir" | "desfazer" } | null>(null);
  const companyZone = useCompanyZone();
  const waiting = returns.flatMap((item) => (item.held?.waiting ? [item.held] : []));
  const close = () => setOpen(null);
  return (
    <>
      {waiting.length > 0 ? (
        <section aria-labelledby="devolucoes-guardadas" className="space-y-3">
          <h2 id="devolucoes-guardadas" className="text-lg font-semibold">Devolução guardada</h2>
          {waiting.map((held) => (
            <div key={held.requestId} role="group" aria-label={`Devolução de ${brl(held.amountCents)} esperando a nota`} className="space-y-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
              <p className="font-medium tabular-nums">Devolução de {brl(held.amountCents)}, guardada em {dateTimeBr(held.heldAt, timeZone === undefined ? companyZone : timeZone)}</p>
              <HeldReturnSteps held={held} />
              {canIssue || canUndo ? (
                <div className="flex flex-wrap gap-2">
                  {canIssue ? <Button type="button" className="min-h-11" onClick={() => setOpen({ held, action: "emitir" })}>Emitir a nota de devolução</Button> : null}
                  {canUndo ? <Button type="button" variant="outline" className="min-h-11" onClick={() => setOpen({ held, action: "desfazer" })}>Desfazer devolução guardada</Button> : null}
                </div>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}
      <Dialog open={open !== null} onOpenChange={(next) => { if (!next) close(); }}>
        {open ? (
          <DialogContent className="max-w-2xl">
            {open.action === "emitir" ? <IssueHeld documentId={documentId} held={open.held} onClose={close} /> : <UndoHeld held={open.held} onClose={close} />}
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}

function Problem({ error }: { error: unknown }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), [error]);
  const info = detailErrorInfo(error);
  return (
    <div ref={ref} role="alert" tabIndex={-1} className="space-y-1 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <p className="font-medium">{info.message}</p>
      {info.uncertain ? <p className="text-foreground">Não deu para confirmar se o pedido chegou. Tentar de novo é seguro: nada se repete.</p> : null}
    </div>
  );
}

function Confirm({ label, pending, disabled, destructive, onClick }: { label: string; pending: boolean; disabled: boolean; destructive?: boolean; onClick: () => void }) {
  return (
    <Button type="button" variant={destructive ? "destructive" : "default"} disabled={disabled || pending} aria-busy={pending} onClick={onClick}>
      {pending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
      {label}
    </Button>
  );
}

function IssueHeld({ documentId, held, onClose }: { documentId: string; held: HeldReturn; onClose: () => void }) {
  const preview = useHeldReturnPreview(documentId, held.requestId);
  const issue = useIssueHeldReturn(held.requestId);
  const [keeper] = useState(() => createIdempotencyKeeper("emitir-devolucao-guardada"));
  const data = preview.data;
  const stale = issue.isError && detailErrorInfo(issue.error).serverCode === "FISCAL_PREVIEW_STALE";
  return (
    <>
      <DialogHeader>
        <DialogTitle>Emitir a nota de devolução</DialogTitle>
        <DialogDescription>Os itens são os da devolução guardada. Confira o imposto de hoje antes de confirmar.</DialogDescription>
      </DialogHeader>
      <div className="space-y-4 text-sm">
        {preview.isPending ? <p role="status" className="text-muted-foreground">Calculando a prévia no servidor…</p> : null}
        {preview.isError ? <Problem error={preview.error} /> : null}
        {data ? <PreviewSummary data={data} /> : null}
        {data?.blocked ? <p role="status">A emissão ainda não foi liberada: a devolução continua guardada, e nada se perde.</p> : null}
        {issue.isError ? <Problem error={issue.error} /> : null}
        {stale ? <Button type="button" size="sm" variant="outline" onClick={() => void preview.refetch()}>Ver a prévia de novo</Button> : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Confirm
          label="Emitir a nota" pending={issue.isPending} disabled={!data || data.blocked === true || !data.capability.available || preview.isFetching}
          onClick={() => data && issue.mutate({ previewHash: data.previewHash, idempotencyKey: keeper.keyFor(data.previewHash) }, { onSuccess: onClose })}
        />
      </DialogFooter>
    </>
  );
}

function UndoHeld({ held, onClose }: { held: HeldReturn; onClose: () => void }) {
  const undo = useCancelHeldReturn(held.requestId);
  const [reason, setReason] = useState("");
  const hintId = useId();
  const text = reason.trim();
  return (
    <>
      <DialogHeader>
        <DialogTitle>Desfazer devolução guardada</DialogTitle>
        <DialogDescription>
          O DZ23 estorna o dinheiro e a mercadoria que esta devolução de {brl(held.amountCents)} já tinha lançado, e os itens voltam a poder ser devolvidos. O que já foi usado ou vendido vira uma pendência para você.
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-4 text-sm">
        <Field label="Por que está desfazendo">
          <Textarea aria-describedby={hintId} value={reason} maxLength={REASON_MAX} onChange={(event) => setReason(event.target.value)} />
        </Field>
        <p id={hintId} className="text-xs text-muted-foreground">De {REASON_MIN} a {REASON_MAX} letras.</p>
        {undo.isError ? <Problem error={undo.error} /> : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Confirm destructive label="Desfazer devolução" pending={undo.isPending} disabled={text.length < REASON_MIN} onClick={() => undo.mutate(text, { onSuccess: onClose })} />
      </DialogFooter>
    </>
  );
}
