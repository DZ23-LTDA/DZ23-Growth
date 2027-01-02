import { Loader2 } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { toCents } from "../../../../backend/shared/src/money";
import { STATUS_PRESENTATION } from "../status-presentation";
import { brl, dateBr } from "../format";
import { CertificateRemovalNext } from "../CertificateRemovalNext";
import { fiscalDocumentPath } from "../paths";

import { ActionSummary } from "./ActionSummary";
import { detailErrorInfo, type DetailErrorInfo } from "./api";
import { useDebouncedValue } from "./hooks";
import { noteHeading } from "./labels";
import { useComplementaryPreview, useIssueComplementary, useRelatedReturns } from "./returns-hooks";

import type { FiscalDocument } from "../api";
import type { ComplementaryInput, ComplementaryPreview, ReturnIssueResult } from "./returns-api";

export interface ComplementaryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  document: FiscalDocument;
  recipientName: string;
  establishmentName: string;
}

const REASON_MIN = 5;
const REASON_MAX = 500;
/** Reais com vírgula ou ponto e até 2 casas ("50", "50,00", "1.234,56"). */
const MONEY = /^\d{1,3}(\.\d{3})*(,\d{1,2})?$|^\d+([.,]\d{1,2})?$/u;

function amountCentsOf(text: string): number | null {
  const value = text.trim();
  if (value === "" || !MONEY.test(value)) return null;
  try {
    return toCents(value);
  } catch {
    return null;
  }
}

/**
 * F4-E4 — nota complementar: só o valor que FALTOU num item da nota original (a complementar só aumenta; para reduzir,
 * devolução ou o ajuste que o contador indicar). Impostos, natureza de operação e se o emissor faz a complementar vêm do
 * servidor; a tela manda o `previewHash` da prévia na confirmação.
 */
export function ComplementaryDialog({ open, onOpenChange, document, recipientName, establishmentName }: ComplementaryDialogProps) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Nota complementar</DialogTitle>
          <DialogDescription>Para o valor que faltou na nota. Nada é enviado até você confirmar.</DialogDescription>
        </DialogHeader>
        <ComplementaryBody document={document} recipientName={recipientName} establishmentName={establishmentName} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ComplementaryBody({ document, recipientName, establishmentName, onClose }: Omit<ComplementaryDialogProps, "open" | "onOpenChange"> & { onClose: () => void }) {
  const related = useRelatedReturns(document.id, true);
  const selectId = useId();
  const [itemId, setItemId] = useState("");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const cents = amountCentsOf(amount);
  const trimmed = reason.trim();
  const input = useMemo<ComplementaryInput | null>(() => (itemId !== "" && cents !== null && cents > 0 && trimmed.length >= REASON_MIN && trimmed.length <= REASON_MAX
    ? { kind: "valor", itemId, amountCents: cents, reason: trimmed } : null), [itemId, cents, trimmed]);
  const debounced = useDebouncedValue(input, 300);
  const preview = useComplementaryPreview(document.id, debounced);
  const issue = useIssueComplementary(document.id);
  const [keeper] = useState(() => createIdempotencyKeeper("complementar-nota"));
  const busyRef = useRef(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const [problem, setProblem] = useState<DetailErrorInfo | null>(null);
  const [result, setResult] = useState<ReturnIssueResult | null>(null);

  useEffect(() => {
    if (problem) alertRef.current?.focus();
  }, [problem]);

  if (related.isPending) return <p role="status" className="text-sm text-muted-foreground">Consultando os itens da nota no servidor…</p>;
  const items = related.data?.balance ?? null;
  if (!items) {
    return (
      <>
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          {related.isError ? detailErrorInfo(related.error).message : (related.data?.balanceUnavailable ?? "Os itens desta nota não estão disponíveis.")}
        </p>
        <DialogFooter><Button type="button" variant="outline" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  if (problem?.heldTaskId) {
    return (
      <>
        <div role="status" aria-label="Complemento guardado" className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
          <p>{problem.message}</p>
          <Link to="/tasks" onClick={onClose} className="font-medium underline underline-offset-4">Abrir Tarefas</Link>
        </div>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  if (result) {
    const authorized = result.document.status === "autorizada";
    return (
      <>
        <div role="status" aria-label="Resultado da complementar" className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
          <p className="font-medium">{authorized ? "Nota complementar autorizada." : `Nota complementar: ${STATUS_PRESENTATION[result.document.status].label}`}</p>
          <Link to={fiscalDocumentPath(result.document.id)} className="font-medium underline underline-offset-4">Abrir a nota complementar</Link>
        </div>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  const current = preview.data && !preview.isError && JSON.stringify(debounced) === JSON.stringify(input) ? preview.data : null;
  const canConfirm = current !== null && (current.capability.available || current.blocked === true) && !issue.isPending && !preview.isFetching;
  const notIncrease = cents !== null && cents <= 0;
  const amountWrong = amount.trim() !== "" && cents === null;
  const previewProblem = preview.isError ? detailErrorInfo(preview.error) : null;

  const confirm = async (data: ComplementaryPreview) => {
    if (busyRef.current || !input) return;
    busyRef.current = true;
    setProblem(null);
    try {
      setResult(await issue.mutateAsync({ ...input, previewHash: data.previewHash, idempotencyKey: keeper.keyFor(data.previewHash) }));
    } catch (error) {
      setProblem(detailErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <>
      <div className="space-y-4 text-sm">
        <ActionSummary action={`Complementar a ${noteHeading(document.type, document.number, document.series)}`} document={document} recipientName={recipientName} establishmentName={establishmentName} />
        <Field label="Item que teve o valor a menor">
          <select
            id={selectId}
            className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            value={itemId}
            onChange={(event) => setItemId(event.target.value)}
          >
            <option value="">Escolha o item</option>
            {items.map((item) => <option key={item.itemId} value={item.itemId}>{item.description}</option>)}
          </select>
        </Field>
        <Field label="Valor que faltou (R$)">
          <Input inputMode="decimal" autoComplete="off" value={amount} aria-invalid={amountWrong || notIncrease} onChange={(event) => setAmount(event.target.value)} />
        </Field>
        {amountWrong ? <p className="text-xs text-danger">Informe o valor em reais, como 50,00.</p> : null}
        {notIncrease ? <p className="text-xs text-danger">A nota complementar só aumenta valor. Para reduzir, use a devolução ou fale com o contador.</p> : null}
        <Field label={`Motivo do complemento (de ${REASON_MIN} a ${REASON_MAX} caracteres; vai nas informações da nota)`}>
          <Textarea value={reason} rows={2} maxLength={REASON_MAX} onChange={(event) => setReason(event.target.value)} />
        </Field>
        {previewProblem ? <div role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 font-medium text-danger">{previewProblem.message}</div> : null}
        {preview.isFetching ? <p role="status" className="text-muted-foreground">Calculando a prévia no servidor…</p> : null}
        {current ? (
          <div className="space-y-3">
            <div role="group" aria-label="Prévia da complementar" className="space-y-2 rounded-md border border-border p-3">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                <dt className="text-muted-foreground">Valor da complementar</dt>
                <dd className="font-medium tabular-nums">{brl(current.preview.result.totals.documentCents)}</dd>
                <dt className="text-muted-foreground">Natureza da operação</dt>
                <dd className="break-words">{current.operationRule.name}</dd>
                <dt className="text-muted-foreground">Data do fato</dt>
                <dd className="tabular-nums">{dateBr(current.factDate)}</dd>
              </dl>
            </div>
            {!current.capability.available ? (
              <p role="alert" className="rounded-md border border-warning/40 bg-warning/10 p-3">{current.capability.reason ?? "O emissor desta empresa não faz nota complementar neste modelo."}</p>
            ) : null}
            {current.preview.warnings.length > 0 ? (
              <ul aria-label="Avisos" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3">
                {current.preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}
              </ul>
            ) : null}
            {current.consequences.length > 0 ? (
              <ul aria-label="Consequências da complementar" className="list-disc space-y-1 pl-5">
                {current.consequences.map((line) => <li key={line}>{line}</li>)}
              </ul>
            ) : null}
          </div>
        ) : null}
        {problem ? (
          <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <p className="font-medium">{problem.message}</p>
            {problem.uncertain ? <p className="text-foreground">Não deu para confirmar se o pedido chegou. Tentar de novo é seguro: a chave é a mesma.</p> : null}
            {problem.certificateRemovalPending ? <CertificateRemovalNext establishmentId={document.establishmentId} onNavigate={onClose} /> : null}
            {problem.serverCode === "FISCAL_PREVIEW_STALE" ? <Button type="button" size="sm" variant="outline" onClick={() => void preview.refetch()}>Ver a prévia de novo</Button> : null}
          </div>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Button type="button" disabled={!canConfirm} aria-busy={issue.isPending} onClick={() => current && void confirm(current)}>
          {issue.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          {current?.blocked ? "Guardar e avisar o contador" : "Confirmar complementar"}
        </Button>
      </DialogFooter>
    </>
  );
}
