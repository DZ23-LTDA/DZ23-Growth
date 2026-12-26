import { AlertTriangle, ArrowLeft, CheckCircle2, Info } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { cn } from "@/lib/utils";

import {
  differenceOf,
  errorMessage,
  reviewProblemsOf,
  serverCodeOf,
  type PdfBatch,
  type PdfLine,
  type PdfReviewProblem,
  type PdfReviewResult,
} from "./api";
import { buildReviewLines, computeTotals, effectiveLine, type EffectiveLine, type LineEdit, type PdfTotals } from "./pdf-review-logic";
import { PDF_PROBLEM_TEXT, PDF_REASON_TEXT, centsToInput, formatCents, formatDateBr, formatDateTimeBr, formatSignedCents, parseMoneyInput } from "./format";
import { useDiscardPdfMutation, useReviewPdfMutation, useStatementPdf } from "./hooks";
import { InlineError } from "./fields";

const LAYOUT_LABEL: Record<string, string> = {
  "valor-cd": "valor com C/D",
  "credito-debito": "colunas de crédito e débito",
  "agrupado-por-dia": "agrupado por dia",
};

/* ------------------------------------------------------------------------------------------------
 * Campos da linha
 * ---------------------------------------------------------------------------------------------- */

function MoneyCell({ label, value, invalid, disabled, onChange }: { label: string; value: number | null; invalid: boolean; disabled: boolean; onChange: (cents: number | null) => void }) {
  const [text, setText] = useState(value === null ? "" : centsToInput(value));
  const [bad, setBad] = useState(false);
  const id = useId();
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        <Input
          aria-label={label}
          aria-invalid={invalid || bad || undefined}
          aria-describedby={bad ? `${id}-erro` : undefined}
          inputMode="decimal"
          autoComplete="off"
          disabled={disabled}
          className={cn("min-w-[7rem] text-right tabular-nums", value !== null && value > 0 && "text-success", value !== null && value < 0 && "text-danger")}
          value={text}
          placeholder="-0,00"
          onChange={(event) => {
            const next = event.target.value;
            setText(next);
            if (next.trim() === "") { setBad(false); onChange(null); return; }
            const parsed = parseMoneyInput(next);
            setBad(parsed === null);
            onChange(parsed);
          }}
        />
      </div>
      {value !== null ? <p className={cn("text-xs", value > 0 ? "text-success" : "text-danger")}>{value > 0 ? "Entrada" : value < 0 ? "Saída" : "Zero"}: {formatSignedCents(value)}</p> : null}
      {bad ? <p id={`${id}-erro`} className="text-xs text-danger">Valor inválido. Use o formato 1.234,56 (saída com sinal de menos).</p> : null}
    </div>
  );
}

function DecisionCell({ entry, problem, disabled, onChange }: { entry: EffectiveLine; problem: string | null; disabled: boolean; onChange: (decision: "importar" | "excluir") => void }) {
  const name = `decisao-${entry.line.id}`;
  const flagged = entry.line.reasons.length > 0;
  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">Decisão da linha {entry.line.lineNo}</legend>
      <div className="flex flex-col gap-1">
        {(["importar", "excluir"] as const).map((value) => (
          <label key={value} className="flex cursor-pointer items-center gap-2 whitespace-nowrap text-sm">
            <input type="radio" name={name} value={value} checked={entry.decision === value} disabled={disabled} onChange={() => onChange(value)} className="size-4 cursor-pointer accent-primary" />
            {value === "importar" ? "Importar" : "Não importar"}
          </label>
        ))}
      </div>
      {flagged && entry.decision === null && !problem ? <p className="mt-1 text-xs text-warning">Escolha uma</p> : null}
    </fieldset>
  );
}

function SituationCell({ entry, problem }: { entry: EffectiveLine; problem: string | null }) {
  const { reasons } = entry.line;
  return (
    <div className="space-y-1 text-sm">
      {reasons.length > 0 ? (
        <ul className="space-y-1">
          {reasons.map((reason) => (
            <li key={reason} className="flex items-start gap-1.5 text-foreground">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
              <span>{PDF_REASON_TEXT[reason] ?? reason}</span>
            </li>
          ))}
        </ul>
      ) : (
        <span className="text-muted-foreground">Lida sem dúvida</span>
      )}
      {entry.edited ? <span className="inline-block rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-xs text-primary">corrigido</span> : null}
      {problem ? <p role="alert" className="text-xs font-medium text-danger">{problem}</p> : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Caixa de totais
 * ---------------------------------------------------------------------------------------------- */

function TotalsBox({ batch, totals }: { batch: PdfBatch; totals: PdfTotals }) {
  const difference = totals.differenceCents;
  const tone = difference === null ? "neutro" : difference === 0 ? "ok" : "atencao";
  return (
    <section aria-label="Totais do extrato em PDF" className="space-y-3 rounded-lg border border-border bg-card p-4">
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div><dt className="text-sm text-muted-foreground">Saldo inicial do PDF</dt><dd className="text-lg font-semibold tabular-nums">{batch.openingBalanceCents === null ? "—" : formatCents(batch.openingBalanceCents)}</dd></div>
        <div><dt className="text-sm text-muted-foreground">Soma das linhas marcadas para importar</dt><dd className="text-lg font-semibold tabular-nums">{formatSignedCents(totals.sumCents)}</dd><dd className="text-xs text-muted-foreground">{totals.importCount} {totals.importCount === 1 ? "linha" : "linhas"}</dd></div>
        <div><dt className="text-sm text-muted-foreground">Saldo final do PDF</dt><dd className="text-lg font-semibold tabular-nums">{batch.closingBalanceCents === null ? "—" : formatCents(batch.closingBalanceCents)}</dd></div>
        <div><dt className="text-sm text-muted-foreground">Diferença</dt><dd className={cn("text-lg font-semibold tabular-nums", tone === "atencao" && "text-warning", tone === "ok" && "text-success")}>{difference === null ? "—" : formatCents(difference)}</dd></div>
      </dl>
      <p
        role="status"
        className={cn(
          "flex items-start gap-2 rounded-md border px-3 py-2 text-sm",
          tone === "ok" && "border-success/30 bg-success/10",
          tone === "atencao" && "border-warning/40 bg-warning/10",
          tone === "neutro" && "border-border bg-muted/40",
        )}
      >
        {tone === "ok" ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" /> : tone === "atencao" ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" /> : <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
        <span>
          {difference === null
            ? "O PDF não trouxe saldos: confira as linhas uma a uma."
            : difference === 0
              ? "Bate com os saldos do PDF."
              : `A soma não bate com os saldos do PDF por ${formatCents(Math.abs(difference))}. Confira as linhas marcadas; se estiver tudo certo, dá para importar mesmo assim.`}
        </span>
      </p>
    </section>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Tela de conferência
 * ---------------------------------------------------------------------------------------------- */

export interface StatementPdfReviewProps {
  bankAccountId: string;
  batchId: string;
  bankAccountName: string;
  /** Voltar para a conciliação sem importar (o rascunho continua guardado). */
  onClose: () => void;
  /** "Ir para a conciliação" depois de importar. */
  onImported: () => void;
}

export function StatementPdfReview({ bankAccountId, batchId, bankAccountName, onClose, onImported }: StatementPdfReviewProps) {
  const companyZone = useCompanyZone();
  const wide = useWideLayout();
  const { can } = useAccess();
  const canEdit = can("reconciliation", "create");
  const query = useStatementPdf(bankAccountId, batchId);
  const review = useReviewPdfMutation(bankAccountId, batchId);
  const discard = useDiscardPdfMutation(bankAccountId, batchId);
  const [edits, setEdits] = useState<Record<string, LineEdit>>({});
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const [problems, setProblems] = useState<Record<number, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDifference, setConfirmDifference] = useState<number | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [result, setResult] = useState<PdfReviewResult | null>(null);

  const batch = query.data;
  const lines = useMemo<EffectiveLine[]>(() => (batch?.lines ?? []).map((line) => effectiveLine(line, edits[line.id])), [batch, edits]);
  const totals = useMemo(() => (batch ? computeTotals(batch, lines) : null), [batch, lines]);
  const flaggedCount = (batch?.lines ?? []).filter((line) => line.reasons.length > 0).length;
  const visible = onlyFlagged ? lines.filter((entry) => entry.line.reasons.length > 0) : lines;
  const open = batch?.status === "extraido";
  const missing = totals ? totals.undecided + totals.incomplete : 0;
  const editable = canEdit && open && !result;

  function patch(line: PdfLine, change: LineEdit) {
    setEdits((current) => {
      const next: LineEdit = { ...current[line.id], ...change };
      // O que voltou a ser igual ao PDF deixa de contar como correção.
      if ("postedOn" in next && next.postedOn === line.postedOn) delete next.postedOn;
      if ("amountCents" in next && next.amountCents === line.amountCents) delete next.amountCents;
      if (next.description !== undefined && next.description === line.description) delete next.description;
      const rest = { ...current };
      if (Object.keys(next).length === 0) delete rest[line.id]; else rest[line.id] = next;
      return rest;
    });
    setProblems({});
  }

  function submit(acceptDifference: boolean) {
    setNotice(null);
    setProblems({});
    review.mutate(
      { lines: buildReviewLines(lines, edits), ...(acceptDifference ? { acceptDifference: true } : {}) },
      {
        onSuccess: (data) => { setConfirmDifference(null); setResult(data); toast.success("Extrato conferido e importado."); },
        onError: (error) => {
          setConfirmDifference(null);
          const code = serverCodeOf(error);
          if (code === "STATEMENT_PDF_REVIEW_INVALID") {
            const found: PdfReviewProblem[] = reviewProblemsOf(error);
            setProblems(Object.fromEntries(found.filter((item) => item.lineNo !== null).map((item) => [item.lineNo as number, PDF_PROBLEM_TEXT[item.problem] ?? item.problem])));
            setNotice(errorMessage(error));
          } else if (code === "STATEMENT_PDF_DIFFERENCE_NOT_ACCEPTED") {
            setConfirmDifference(differenceOf(error) ?? totals?.differenceCents ?? 0);
          } else if (code === "STATEMENT_PDF_BATCH_CLOSED") {
            setNotice("Alguém já conferiu ou descartou este extrato. Atualizei a tela com o que ficou.");
            void query.refetch();
          } else {
            setNotice(errorMessage(error));
          }
        },
      },
    );
  }

  function start() {
    if (!totals || missing > 0 || totals.importCount === 0 || review.isPending) return;
    if (totals.differenceCents !== null && totals.differenceCents !== 0) { setConfirmDifference(totals.differenceCents); return; }
    submit(false);
  }

  const header = batch ? (
    <header className="space-y-1">
      <h2 className="text-lg font-semibold text-foreground">Conferir extrato em PDF</h2>
      <p className="text-sm text-muted-foreground">
        Conta: {bankAccountName} · leiaute reconhecido: {LAYOUT_LABEL[batch.layout] ?? batch.layout}
        {batch.periodFrom && batch.periodTo ? ` · período de ${formatDateBr(batch.periodFrom)} a ${formatDateBr(batch.periodTo)}` : ""} · {batch.pageCount} {batch.pageCount === 1 ? "página" : "páginas"}
      </p>
      <p className="text-sm text-muted-foreground">
        Lido em {formatDateTimeBr(batch.createdAt, companyZone)}.{" "}
        {open ? `Este rascunho some em 30 dias (${formatDateBr(batch.expiresAt)}) se ninguém conferir. O PDF em si não fica guardado.` : null}
      </p>
    </header>
  ) : null;

  return (
    <div className="space-y-4">
      <Button type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft aria-hidden="true" />Voltar à conciliação</Button>
      <ScreenBody
        query={query}
        isEmpty={() => false}
        empty={{ title: "Extrato em PDF não encontrado" }}
        loadingTitle="Abrindo o extrato em PDF…"
        errorTitle="Não foi possível abrir este extrato em PDF"
      >
        {batch && totals ? (
          <div className="space-y-4">
            {header}
            {!canEdit && open ? <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">Você pode ver o rascunho e os totais, mas o seu perfil não confere nem importa extratos. Peça a quem administra a empresa para liberar “Conciliação: criar”.</p> : null}
            {!open ? (
              <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-foreground">
                {batch.status === "descartado" ? "Este extrato em PDF foi descartado: nada foi importado." : `Este extrato em PDF já foi conferido e importado${batch.importedLines !== null ? ` (${batch.importedLines} ${batch.importedLines === 1 ? "linha" : "linhas"})` : ""}.`}
              </p>
            ) : null}
            <TotalsBox batch={batch} totals={totals} />

            {result ? (
              <div role="status" className="space-y-2 rounded-lg border border-success/40 bg-success/10 p-4">
                <p className="font-medium text-foreground">
                  {result.newLines} {result.newLines === 1 ? "lançamento entrou" : "lançamentos entraram"} no extrato ({result.duplicateLines} {result.duplicateLines === 1 ? "já existia e não foi repetido" : "já existiam e não foram repetidos"}).
                </p>
                <p className="text-sm text-muted-foreground">A conciliação automática já rodou nas linhas novas. As que sobraram esperam você em “A conciliar”.</p>
                <Button type="button" onClick={onImported}>Ir para a conciliação</Button>
              </div>
            ) : null}

            {open && !result ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm text-muted-foreground">{batch.totalLines} linhas lidas, {flaggedCount} {flaggedCount === 1 ? "marcada" : "marcadas"} para você olhar.</p>
                  <Button type="button" size="sm" variant={onlyFlagged ? "default" : "outline"} aria-pressed={onlyFlagged} onClick={() => setOnlyFlagged((current) => !current)}>
                    Só as marcadas ({flaggedCount})
                  </Button>
                </div>
                {notice ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-foreground">{notice}</p> : null}

                {wide ? (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[60rem] border-collapse text-left text-sm">
                      <caption className="sr-only">Linhas lidas do extrato em PDF para conferir</caption>
                      <thead>
                        <tr className="border-b border-border text-xs text-muted-foreground">
                          {["Nº", "Data", "Descrição", "Documento", "Valor", "Saldo do PDF", "Situação", "Decisão"].map((title) => (<th key={title} scope="col" className="px-2 py-2 font-medium">{title}</th>))}
                        </tr>
                      </thead>
                      <tbody>
                        {visible.map((entry) => (
                          <tr key={entry.line.id} data-flagged={entry.line.reasons.length > 0 || undefined} className={cn("border-b border-border align-top", entry.line.reasons.length > 0 && "bg-warning/10")}>
                            <td className="px-2 py-2 tabular-nums">{entry.line.lineNo}</td>
                            <td className="px-2 py-2"><DateField entry={entry} disabled={!editable} onChange={(value) => patch(entry.line, { postedOn: value })} /></td>
                            <td className="px-2 py-2"><DescriptionField entry={entry} disabled={!editable} onChange={(value) => patch(entry.line, { description: value })} /></td>
                            <td className="px-2 py-2 break-all text-muted-foreground">{entry.line.document ?? "—"}</td>
                            <td className="px-2 py-2"><MoneyCell label={`Valor da linha ${entry.line.lineNo}`} value={entry.amountCents} invalid={Boolean(problems[entry.line.lineNo])} disabled={!editable} onChange={(cents) => patch(entry.line, { amountCents: cents })} /></td>
                            <td className="px-2 py-2 tabular-nums text-muted-foreground">{entry.line.balanceAfterCents === null ? "—" : formatCents(entry.line.balanceAfterCents)}</td>
                            <td className="px-2 py-2"><SituationCell entry={entry} problem={problems[entry.line.lineNo] ?? null} /></td>
                            <td className="px-2 py-2"><DecisionCell entry={entry} problem={problems[entry.line.lineNo] ?? null} disabled={!editable} onChange={(decision) => patch(entry.line, { decision })} /></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <ul className="space-y-3" aria-label="Linhas lidas do extrato em PDF para conferir">
                    {visible.map((entry) => (
                      <li key={entry.line.id} data-flagged={entry.line.reasons.length > 0 || undefined} className={cn("space-y-3 rounded-lg border border-border p-3", entry.line.reasons.length > 0 && "border-warning/50 bg-warning/10")}>
                        <p className="text-xs font-medium text-muted-foreground">Linha {entry.line.lineNo}{entry.line.document ? ` · doc. ${entry.line.document}` : ""}{entry.line.balanceAfterCents !== null ? ` · saldo do PDF ${formatCents(entry.line.balanceAfterCents)}` : ""}</p>
                        <SituationCell entry={entry} problem={problems[entry.line.lineNo] ?? null} />
                        <DateField entry={entry} disabled={!editable} onChange={(value) => patch(entry.line, { postedOn: value })} />
                        <DescriptionField entry={entry} disabled={!editable} onChange={(value) => patch(entry.line, { description: value })} />
                        <MoneyCell label={`Valor da linha ${entry.line.lineNo}`} value={entry.amountCents} invalid={Boolean(problems[entry.line.lineNo])} disabled={!editable} onChange={(cents) => patch(entry.line, { amountCents: cents })} />
                        <DecisionCell entry={entry} problem={problems[entry.line.lineNo] ?? null} disabled={!editable} onChange={(decision) => patch(entry.line, { decision })} />
                      </li>
                    ))}
                  </ul>
                )}
                {visible.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma linha marcada: tudo foi lido sem dúvida.</p> : null}

                {canEdit ? (
                  <div className="sticky bottom-0 z-10 -mx-1 flex flex-col gap-2 border-t border-border bg-background/95 px-1 py-3 backdrop-blur sm:flex-row sm:items-center sm:justify-between">
                    <p role="status" className="text-sm text-muted-foreground">
                      {missing > 0
                        ? `Faltam ${missing} ${missing === 1 ? "linha" : "linhas"} para decidir ou completar.`
                        : totals.importCount === 0
                          ? "Nenhuma linha marcada para importar. Se o extrato não serve, use Descartar."
                          : `${totals.importCount} ${totals.importCount === 1 ? "linha pronta" : "linhas prontas"} para importar.`}
                    </p>
                    <div className="flex flex-col-reverse gap-2 sm:flex-row">
                      <Button type="button" variant="outline" onClick={() => setConfirmDiscard(true)} disabled={discard.isPending}>Descartar</Button>
                      <Button type="button" onClick={start} disabled={missing > 0 || totals.importCount === 0 || review.isPending} aria-busy={review.isPending}>
                        {review.isPending ? "Importando…" : "Conferir e importar"}
                      </Button>
                    </div>
                  </div>
                ) : null}
                <InlineError>{discard.isError ? errorMessage(discard.error) : null}</InlineError>
              </>
            ) : null}
          </div>
        ) : null}
      </ScreenBody>

      <ConfirmDialog
        open={confirmDifference !== null}
        onOpenChange={(next) => { if (!next) setConfirmDifference(null); }}
        title="A soma não bate"
        description={`A soma não bate com os saldos do PDF por ${formatCents(Math.abs(confirmDifference ?? 0))}. Importar mesmo assim?`}
        confirmLabel="Importar mesmo assim"
        cancelLabel="Voltar e conferir"
        onConfirm={() => submit(true)}
      />
      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Descartar este extrato em PDF?"
        description="Descartar este extrato em PDF? Nada será importado."
        confirmLabel="Descartar"
        destructive
        onConfirm={() => discard.mutate(undefined, { onSuccess: () => { toast.success("Extrato em PDF descartado."); onClose(); } })}
      />
    </div>
  );
}

function DateField({ entry, disabled, onChange }: { entry: EffectiveLine; disabled: boolean; onChange: (value: string | null) => void }): ReactNode {
  return (
    <Input
      type="date"
      aria-label={`Data da linha ${entry.line.lineNo}`}
      value={entry.postedOn ?? ""}
      disabled={disabled}
      aria-invalid={(entry.decision === "importar" && entry.postedOn === null) || undefined}
      onChange={(event) => onChange(event.target.value || null)}
    />
  );
}

function DescriptionField({ entry, disabled, onChange }: { entry: EffectiveLine; disabled: boolean; onChange: (value: string) => void }): ReactNode {
  return (
    <Input
      aria-label={`Descrição da linha ${entry.line.lineNo}`}
      className="min-w-[13rem]"
      value={entry.description}
      disabled={disabled}
      maxLength={500}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}
