import { Loader2 } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { STATUS_PRESENTATION } from "../status-presentation";
import { brl, centsFromText, dateBr } from "../format";
import { CertificateRemovalNext } from "../CertificateRemovalNext";
import { fiscalDocumentPath } from "../paths";

import { ActionSummary } from "./ActionSummary";
import { detailErrorInfo, type DetailErrorInfo } from "./api";
import { HeldReturnSteps } from "./HeldReturnSteps";
import { useDebouncedValue } from "./hooks";
import { noteHeading } from "./labels";
import { useIssueReturn, useRelatedReturns, useReturnPreview } from "./returns-hooks";

import type { FiscalDocument } from "../api";
import type { ReturnBalanceLine, ReturnIssueResult, ReturnLine, ReturnPreview } from "./returns-api";

export interface ReturnDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  document: FiscalDocument;
  recipientName: string;
  establishmentName: string;
}

/** Mesmo formato que o servidor aceita (texto decimal com ponto, até 4 casas); o servidor confere de novo. */
const QUANTITY = /^\d{1,9}(\.\d{1,4})?$/u;
const isPositive = (value: string) => QUANTITY.test(value) && Number(value) > 0;

/**
 * F4-E4 — devolução total ou parcial, por item e quantidade. O saldo de cada item (faturado, já devolvido, disponível), os
 * impostos, a natureza de operação, o CFOP e se o emissor faz a devolução vêm do servidor; a tela só junta as quantidades,
 * mostra a prévia e manda o `previewHash` dela na confirmação. A chave de idempotência é a mesma para a mesma prévia
 * (clique duplo e rede que caiu não criam duas notas).
 */
export function ReturnDialog({ open, onOpenChange, document, recipientName, establishmentName }: ReturnDialogProps) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Devolver itens da nota</DialogTitle>
          <DialogDescription>Escolha o que volta. Nada é enviado até você confirmar.</DialogDescription>
        </DialogHeader>
        <ReturnBody document={document} recipientName={recipientName} establishmentName={establishmentName} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ReturnBody({ document, recipientName, establishmentName, onClose }: Omit<ReturnDialogProps, "open" | "onOpenChange"> & { onClose: () => void }) {
  const related = useRelatedReturns(document.id, true);
  const [quantities, setQuantities] = useState<Record<string, string>>({});

  if (related.isPending) return <p role="status" className="text-sm text-muted-foreground">Consultando o saldo de cada item no servidor…</p>;
  if (related.isError) {
    return (
      <>
        <div role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm font-medium text-danger">{detailErrorInfo(related.error).message}</div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          <Button type="button" onClick={() => void related.refetch()}>Tentar de novo</Button>
        </DialogFooter>
      </>
    );
  }
  const balance = related.data.balance;
  if (!balance) {
    return (
      <>
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">{related.data.balanceUnavailable ?? "O saldo desta nota não está disponível."}</p>
        <DialogFooter><Button type="button" variant="outline" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }
  return (
    <ReturnForm
      document={document} recipientName={recipientName} establishmentName={establishmentName} balance={balance} quantities={quantities}
      onQuantities={setQuantities} onClose={onClose}
    />
  );
}

interface FormProps {
  document: FiscalDocument;
  recipientName: string;
  establishmentName: string;
  balance: ReturnBalanceLine[];
  quantities: Record<string, string>;
  onQuantities: (next: Record<string, string>) => void;
  onClose: () => void;
}

function ReturnForm({ document, recipientName, establishmentName, balance, quantities, onQuantities, onClose }: FormProps) {
  const lines = useMemo<ReturnLine[]>(() => balance
    .filter((item) => isPositive((quantities[item.itemId] ?? "").trim()))
    .map((item) => ({ itemId: item.itemId, quantity: quantities[item.itemId]!.trim() })), [balance, quantities]);
  const invalid = balance.some((item) => {
    const value = (quantities[item.itemId] ?? "").trim();
    return value !== "" && !QUANTITY.test(value);
  });
  const debounced = useDebouncedValue(invalid ? [] : lines, 300);
  const preview = useReturnPreview(document.id, debounced);
  const issue = useIssueReturn(document.id);
  const [keeper] = useState(() => createIdempotencyKeeper("devolver-nota"));
  const busyRef = useRef(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const [problem, setProblem] = useState<DetailErrorInfo | null>(null);
  const settledHintId = useId();
  const [settled, setSettled] = useState("");
  const [result, setResult] = useState<ReturnIssueResult | null>(null);

  useEffect(() => {
    if (problem) alertRef.current?.focus();
  }, [problem]);

  const current = preview.data && !preview.isError && JSON.stringify(debounced) === JSON.stringify(lines) && !invalid ? preview.data : null;
  const amountCents = current?.preview.result.totals.documentCents ?? 0;
  const settledCents = centsFromText(settled);
  // Vazio: nada foi acertado por fora. Com desconto à mão na conta da venda, o servidor exige o valor, nem que seja zero.
  const handDiscountCents = current?.handDiscountCents ?? 0;
  const settledWrong = settled.trim() !== "" && (settledCents === null || (current !== null && settledCents > amountCents));
  const settledMissing = handDiscountCents > 0 && settled.trim() === "";
  const canConfirm = current !== null && !settledWrong && !settledMissing && (current.capability.available || current.blocked === true) && !issue.isPending && !preview.isFetching;

  const confirm = async (data: ReturnPreview) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    try {
      setResult(await issue.mutateAsync({ lines, previewHash: data.previewHash, idempotencyKey: keeper.keyFor(`${data.previewHash}:${settledCents ?? ""}`),
        ...(settledCents === null ? {} : { settledByHandCents: settledCents }) }));
    } catch (error) {
      setProblem(detailErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  if (problem?.heldTaskId) {
    return (
      <>
        <div role="status" aria-label="Devolução guardada" className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
          <p>{problem.message}</p>
          {problem.held ? <HeldReturnSteps held={problem.held} /> : null}
          <Link to="/tasks" onClick={onClose} className="font-medium underline underline-offset-4">Abrir Tarefas</Link>
        </div>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  if (result) {
    const status = STATUS_PRESENTATION[result.document.status];
    const authorized = result.document.status === "autorizada";
    return (
      <>
        <div role="status" aria-label="Resultado da devolução" className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
          <p className="font-medium">{authorized ? "Devolução autorizada." : `Nota de devolução: ${status.label}`}</p>
          {!authorized ? <p>O DZ23 acompanha a nota com o emissor e atualiza a situação sozinho.</p> : null}
          <Link to={fiscalDocumentPath(result.document.id)} aria-label="Abrir a nota de devolução" className="font-medium underline underline-offset-4">Abrir a nota de devolução</Link>
        </div>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  const fillAll = () => onQuantities(Object.fromEntries(balance.map((item) => [item.itemId, item.available === "0" ? "" : item.available])));
  const stale = problem?.serverCode === "FISCAL_PREVIEW_STALE" || problem?.stale === true;
  const previewProblem = preview.isError ? detailErrorInfo(preview.error) : null;

  return (
    <>
      <div className="space-y-4 text-sm">
        <ActionSummary action={`Devolver itens da ${noteHeading(document.type, document.number, document.series)}`} document={document} recipientName={recipientName} establishmentName={establishmentName} />
        <fieldset className="space-y-3">
          <legend className="font-medium">Itens e quantidades a devolver</legend>
          <Button type="button" size="sm" variant="outline" onClick={fillAll}>Devolver tudo o que está disponível</Button>
          <ul className="space-y-3">
            {balance.map((item) => {
              const id = `devolver-${item.itemId}`;
              const value = quantities[item.itemId] ?? "";
              const wrong = value.trim() !== "" && !QUANTITY.test(value.trim());
              return (
                <li key={item.itemId} className="space-y-1 rounded-md border border-border p-3">
                  <p className="break-words font-medium">{item.description}</p>
                  <p className="text-xs text-muted-foreground tabular-nums">Faturado {item.invoiced} · Já devolvido {item.returned} · Disponível {item.available}</p>
                  <label htmlFor={id} className="sr-only">Quantidade a devolver de {item.description}</label>
                  <Input
                    id={id}
                    inputMode="decimal"
                    autoComplete="off"
                    className="max-w-40"
                    value={value}
                    disabled={item.available === "0"}
                    aria-invalid={wrong}
                    aria-describedby={wrong ? `${id}-erro` : undefined}
                    onChange={(event) => onQuantities({ ...quantities, [item.itemId]: event.target.value })}
                  />
                  {wrong ? <p id={`${id}-erro`} className="text-xs text-danger">Use ponto e até 4 casas (ex.: 2 ou 1.5).</p> : null}
                </li>
              );
            })}
          </ul>
        </fieldset>
        {lines.length === 0 && !invalid ? <p className="text-muted-foreground">Informe a quantidade de pelo menos um item.</p> : null}
        {previewProblem ? <div role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 font-medium text-danger">{previewProblem.message}</div> : null}
        {preview.isFetching && lines.length > 0 ? <p role="status" className="text-muted-foreground">Calculando a prévia no servidor…</p> : null}
        {current ? <PreviewSummary data={current} /> : null}
        {current ? (
          <div className="space-y-2 rounded-md border border-border p-3">
            {handDiscountCents > 0 ? (
              <p role="note" aria-label="Desconto já lançado nesta venda">
                A conta desta venda já tem {brl(handDiscountCents)} de desconto lançado à mão. Diga quanto dele é desta devolução, para o DZ23 não abater duas vezes. Se não é desta, informe 0.
              </p>
            ) : null}
            <Field label="Quanto você já descontou ou devolveu por fora (R$)">
              <Input inputMode="decimal" autoComplete="off" className="max-w-40" value={settled} required={handDiscountCents > 0} aria-invalid={settledWrong} aria-describedby={settledHintId} onChange={(event) => setSettled(event.target.value)} />
            </Field>
            <p id={settledHintId} className="text-xs text-muted-foreground">Preencha só se já acertou com o cliente fora do DZ23 ou no Financeiro. O DZ23 lança só o que falta.</p>
            {settledWrong ? <p role="alert" className="text-xs text-danger">Informe um valor em reais, como 50,00, até {brl(amountCents)}.</p> : null}
          </div>
        ) : null}
        {problem ? (
          <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <p className="font-medium">{problem.message}</p>
            {problem.uncertain ? <p className="text-foreground">Não deu para confirmar se o pedido chegou. Tentar de novo é seguro: a chave é a mesma.</p> : null}
            {problem.certificateRemovalPending ? <CertificateRemovalNext establishmentId={document.establishmentId} onNavigate={onClose} /> : null}
            {stale ? <Button type="button" size="sm" variant="outline" onClick={() => void preview.refetch()}>Ver a prévia de novo</Button> : null}
          </div>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Button type="button" disabled={!canConfirm} aria-busy={issue.isPending} onClick={() => current && void confirm(current)}>
          {issue.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          {current?.blocked ? "Guardar a devolução" : "Confirmar devolução"}
        </Button>
      </DialogFooter>
    </>
  );
}

function ClosingDifference({ paidCents, returnedCents, rounding }: NonNullable<ReturnPreview["closing"]>) {
  const difference = returnedCents - paidCents;
  return (
    <p role="note" aria-label="Diferença para o que o cliente pagou" className="rounded-md border border-warning/40 bg-warning/10 p-3 tabular-nums">
      O cliente pagou {brl(paidCents)}. Com esta devolução, as notas de devolução somam {brl(returnedCents)}: {brl(Math.abs(difference))} {difference > 0 ? "a mais" : "a menos"}.{" "}
      {rounding ? "É arredondamento do imposto. Acerte essa diferença com o cliente."
        : "O imposto calculado hoje é diferente do cobrado na venda. Confirme com o contador antes de devolver."}
    </p>
  );
}

export function PreviewSummary({ data }: { data: ReturnPreview }) {
  const cfops = [...new Set(data.preview.items.map((item) => item.cfop).filter((cfop): cfop is string => cfop !== null))];
  return (
    <div className="space-y-3">
      <div role="group" aria-label="Prévia da devolução" className="space-y-2 rounded-md border border-border p-3">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          <dt className="text-muted-foreground">Valor da devolução</dt>
          <dd className="font-medium tabular-nums">{brl(data.preview.result.totals.documentCents)}</dd>
          <dt className="text-muted-foreground">Natureza da operação</dt>
          <dd className="break-words">{data.operationRule.name}</dd>
          {cfops.length > 0 ? (
            <>
              <dt className="text-muted-foreground">CFOP</dt>
              <dd className="tabular-nums">{cfops.map((cfop) => `CFOP ${cfop}`).join(", ")}</dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">Data do fato</dt>
          <dd className="tabular-nums">{dateBr(data.factDate)}</dd>
        </dl>
        <ul aria-label="Itens devolvidos" className="space-y-1">
          {data.items.map((item) => (
            <li key={item.itemId} className="flex flex-wrap justify-between gap-x-3 tabular-nums">
              <span className="break-words">{item.description} · {item.quantity}</span>
              <span>{brl(item.grossCents)}</span>
            </li>
          ))}
        </ul>
      </div>
      {data.closing ? <ClosingDifference {...data.closing} /> : null}
      {!data.capability.available ? (
        <p role="alert" className="rounded-md border border-warning/40 bg-warning/10 p-3">{data.capability.reason ?? "O emissor desta empresa não faz devolução neste modelo."}</p>
      ) : null}
      {data.preview.warnings.length > 0 ? (
        <ul aria-label="Avisos do cálculo" className="list-disc space-y-1 pl-5 text-muted-foreground">
          {data.preview.warnings.map((line) => <li key={line}>{line}</li>)}
        </ul>
      ) : null}
      {data.consequences.length > 0 ? (
        <ul aria-label="Consequências da devolução" className="list-disc space-y-1 pl-5">
          {data.consequences.map((line) => <li key={line}>{line}</li>)}
        </ul>
      ) : null}
    </div>
  );
}
