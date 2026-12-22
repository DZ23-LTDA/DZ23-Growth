import { Loader2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/features/catalog/fields";
import { centsToInput, parseMoneyCents } from "@/features/finance/format";
import { useCategories, useCostCenters } from "@/features/finance/hooks";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { FiscalEnvironmentSeal } from "../FiscalStatusBadge";
import { brl, dateBr } from "../format";

import { PURCHASE_NOTES_LINK, payableLink, receivedErrorInfo, type CreatedPayable, type PayableSuggestion, type ReceivedErrorInfo, type ReceivedNote } from "./api";
import { useCreatePayable, usePayableSuggestion } from "./hooks";
import { cnpjText } from "./labels";

export interface CreatePayableDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  note: ReceivedNote;
  establishmentName: string | null;
}

/**
 * F4-I4 — conta a pagar sugerida da nota recebida. Mostra as parcelas que o servidor leu do XML (ou uma parcela pelo valor da nota),
 * deixa ajustar vencimentos e valores desde que a soma feche com o total, e pede categoria (despesa) e centro de custo. O servidor
 * confere tudo de novo e lança uma conta só por nota. Dinheiro: o que a pessoa digita em reais vira centavos com o utilitário do
 * projeto; o navegador não calcula imposto.
 */
export function CreatePayableDialog({ open, onOpenChange, note, establishmentName }: CreatePayableDialogProps) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Lançar conta a pagar</DialogTitle>
          <DialogDescription>Confira as parcelas e escolha a categoria. Nada é lançado até você confirmar.</DialogDescription>
        </DialogHeader>
        {note.environment === "homologacao"
          ? <HomologationNote onClose={() => onOpenChange(false)} />
          : <PayableBody note={note} establishmentName={establishmentName} onClose={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

/** R-F4-18: nota de homologação (teste, sem valor fiscal) não gera efeito financeiro; a tela avisa antes de abrir o XML. */
function HomologationNote({ onClose }: { onClose: () => void }) {
  return (
    <>
      <div role="status" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
        <p className="font-medium">Nota de homologação (teste, sem valor fiscal): não vira conta a pagar.</p>
        <p>Lance a conta pela nota de produção ou à mão em Contas a pagar.</p>
      </div>
      <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
    </>
  );
}

interface BodyProps {
  note: ReceivedNote;
  establishmentName: string | null;
  onClose: () => void;
}

function PayableBody({ note, establishmentName, onClose }: BodyProps) {
  const suggestion = usePayableSuggestion(note.id);

  if (suggestion.isPending) return <p role="status" className="text-sm text-muted-foreground">Lendo o XML da nota no servidor…</p>;
  if (suggestion.isError) {
    const info = receivedErrorInfo(suggestion.error);
    return (
      <>
        <div role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm font-medium text-danger">{info.message}</div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          <Button type="button" onClick={() => void suggestion.refetch()}>Tentar de novo</Button>
        </DialogFooter>
      </>
    );
  }
  if (suggestion.data.payableDocumentId) {
    return (
      <>
        <div role="status" className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
          <p>Esta nota já virou conta a pagar. Não há o que lançar de novo.</p>
          <Link to={payableLink(suggestion.data.payableDocumentId)} className="font-medium text-primary underline underline-offset-4">Ver a conta a pagar</Link>
        </div>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }
  return <PayableForm note={note} establishmentName={establishmentName} suggestion={suggestion.data} onClose={onClose} />;
}

interface Line {
  dueDate: string;
  amount: string;
}

interface FormProps {
  note: ReceivedNote;
  establishmentName: string | null;
  suggestion: PayableSuggestion;
  onClose: () => void;
}

const toLines = (suggestion: PayableSuggestion): Line[] => suggestion.installments.map((item) => ({ dueDate: item.dueDate, amount: centsToInput(item.amountCents) }));

function PayableForm({ note, establishmentName, suggestion, onClose }: FormProps) {
  const categories = useCategories();
  const costCenters = useCostCenters();
  const create = useCreatePayable(note.id);
  const [keeper] = useState(() => createIdempotencyKeeper("lancar-conta-nota"));
  const busyRef = useRef(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const initial = useMemo(() => toLines(suggestion), [suggestion]);
  const [lines, setLines] = useState<Line[]>(initial);
  const [categoryId, setCategoryId] = useState("");
  const [costCenterId, setCostCenterId] = useState("");
  const [problem, setProblem] = useState<ReceivedErrorInfo | null>(null);
  const [acceptMismatch, setAcceptMismatch] = useState(false);
  const [created, setCreated] = useState<CreatedPayable | null>(null);

  useEffect(() => {
    if (problem) alertRef.current?.focus();
  }, [problem]);

  const parsed = lines.map((line) => ({ dueDate: line.dueDate, cents: parseMoneyCents(line.amount) }));
  const invalidIndex = parsed.findIndex((line) => line.cents === null || line.cents <= 0 || line.dueDate === "");
  const edited = lines.some((line, index) => line.dueDate !== initial[index]?.dueDate || line.amount !== initial[index]?.amount);
  const sum = parsed.reduce((total, line) => total + (line.cents ?? 0), 0);
  const gap = suggestion.totalCents - sum;
  const closes = invalidIndex === -1 && gap === 0;
  const mismatch = problem?.totalMismatch ?? null;
  const ready = closes && categoryId !== "" && (mismatch === null || acceptMismatch);

  const setLine = (index: number, patch: Partial<Line>) => {
    setLines((current) => current.map((line, at) => (at === index ? { ...line, ...patch } : line)));
    // A divergência avisada era a destas parcelas: mexeu nelas, a conta é outra e o servidor confere de novo.
    if (mismatch) {
      setProblem(null);
      setAcceptMismatch(false);
    }
  };

  const confirm = async () => {
    if (busyRef.current || !ready) return;
    busyRef.current = true;
    setProblem(null);
    const installments = edited ? parsed.map((line) => ({ dueDate: line.dueDate, amountCents: line.cents ?? 0 })) : undefined;
    const input = {
      categoryId,
      ...(costCenterId ? { costCenterId } : {}),
      ...(installments ? { installments } : {}),
      ...(mismatch && acceptMismatch ? { acceptTotalMismatch: true as const } : {}),
    };
    try {
      setCreated(await create.mutateAsync({ ...input, idempotencyKey: keeper.keyFor(JSON.stringify(input)) }));
    } catch (error) {
      setProblem(receivedErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  if (created) {
    const count = created.payable.installments.length;
    return (
      <>
        <div role="status" className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
          <p>{`Conta a pagar lançada: ${count === 1 ? "1 parcela" : `${count} parcelas`}, total ${brl(created.payable.totalCents)}.`}</p>
          <Link to={payableLink(created.payable.documentId)} className="font-medium text-primary underline underline-offset-4">Ver a conta a pagar</Link>
        </div>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  const expenseCategories = (categories.data ?? []).filter((item) => item.kind === "despesa" && item.active);
  const supplier = suggestion.supplier;

  return (
    <>
      <div className="space-y-4 text-sm">
        <div role="group" aria-label="Resumo da conta a pagar" className="space-y-2 rounded-md border border-border p-3">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            <dt className="text-muted-foreground">Fornecedor</dt>
            <dd className="break-words">
              <span className="font-medium">{supplier.name}</span>
              <span className="block text-xs text-muted-foreground">{cnpjText(supplier.document)}</span>
              {supplier.willCreate ? <span className="block text-xs text-muted-foreground">Ainda não cadastrado: será cadastrado com os dados do XML.</span> : null}
            </dd>
            <dt className="text-muted-foreground">Valor total</dt>
            <dd className="tabular-nums">{brl(suggestion.totalCents)}</dd>
            <dt className="text-muted-foreground">Competência</dt>
            <dd className="tabular-nums">{dateBr(suggestion.competenceDate)}</dd>
            {suggestion.documentNumber ? (
              <>
                <dt className="text-muted-foreground">Nº do documento</dt>
                <dd className="tabular-nums">{suggestion.documentNumber}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">Estabelecimento</dt>
            <dd className="break-words">{establishmentName ?? "Estabelecimento da nota"}</dd>
          </dl>
          <FiscalEnvironmentSeal environment={note.environment} />
        </div>

        {suggestion.warnings.length > 0 ? (
          <ul aria-label="Avisos do servidor" className="list-disc space-y-1 rounded-md border border-warning/40 bg-warning/10 py-3 pl-8 pr-3">
            {suggestion.warnings.map((warning) => <li key={warning}>{warning}</li>)}
          </ul>
        ) : null}

        <fieldset className="space-y-3">
          <legend className="font-medium">Parcelas</legend>
          <p className="text-xs text-muted-foreground">
            {suggestion.source === "xml" ? "Parcelas lidas do XML da nota." : "A nota não traz parcelas: uma parcela pelo valor da nota, na data da emissão."} Você pode ajustar datas e valores.
          </p>
          {lines.map((line, index) => (
            <div key={index} className="grid gap-3 sm:grid-cols-2">
              <Field label={`Vencimento da parcela ${index + 1}`}>
                <Input type="date" value={line.dueDate} aria-invalid={invalidIndex === index ? true : undefined} onChange={(event) => setLine(index, { dueDate: event.target.value })} />
              </Field>
              <Field label={`Valor da parcela ${index + 1} (R$)`}>
                <Input value={line.amount} inputMode="decimal" aria-invalid={invalidIndex === index ? true : undefined} onChange={(event) => setLine(index, { amount: event.target.value })} />
              </Field>
            </div>
          ))}
          <p role="status" className={closes ? "text-xs text-muted-foreground" : "text-xs font-medium text-danger"}>{sumMessage(invalidIndex, gap)}</p>
        </fieldset>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Categoria">
            <NativeSelect value={categoryId} onChange={(event) => setCategoryId(event.target.value)}>
              <option value="">Escolha…</option>
              {expenseCategories.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </NativeSelect>
          </Field>
          <Field label="Centro de custo">
            <NativeSelect value={costCenterId} onChange={(event) => setCostCenterId(event.target.value)}>
              <option value="">Sem centro de custo</option>
              {(costCenters.data ?? []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </NativeSelect>
          </Field>
        </div>
        {categories.isError ? <p className="text-xs text-danger">Não foi possível carregar as categorias. Feche e abra de novo para tentar outra vez.</p> : null}

        {suggestion.ddaMatches.length > 0 ? (
          <section aria-label="Boletos do DDA com o mesmo valor" className="space-y-1 rounded-md border border-border p-3">
            <h3 className="font-medium">Boletos do DDA com o mesmo valor</h3>
            <p className="text-xs text-muted-foreground">Só uma sugestão para você conferir o vínculo depois; nada é ligado agora.</p>
            <ul className="space-y-1">
              {suggestion.ddaMatches.map((match) => (
                <li key={match.id}>{`${match.beneficiaryName} · ${brl(match.amountCents)} · vence em ${dateBr(match.dueDate)} · ${match.matches === "total" ? "mesmo valor da nota" : `mesmo valor da parcela ${match.installmentNumber ?? ""}`.trim()}`}</li>
              ))}
            </ul>
          </section>
        ) : null}

        {problem ? (
          <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <p className="font-medium">{problem.message}</p>
            {mismatch ? (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-foreground">
                <dt>Total da nota</dt>
                <dd className="tabular-nums">{brl(mismatch.noteTotalCents)}</dd>
                <dt>Soma das parcelas</dt>
                <dd className="tabular-nums">{brl(mismatch.payableTotalCents)}</dd>
                <dt>Diferença</dt>
                <dd className="tabular-nums">{differenceText(mismatch.noteTotalCents, mismatch.payableTotalCents)}</dd>
              </dl>
            ) : null}
            {problem.uncertain ? <p className="text-foreground">Não deu para confirmar se o pedido chegou. Tentar de novo é seguro: a chave é a mesma.</p> : null}
            {problem.payableDocumentId ? <Link to={payableLink(problem.payableDocumentId)} className="font-medium underline underline-offset-4">Ver a conta a pagar</Link> : null}
            {problem.openManualReceipt ? <Link to={PURCHASE_NOTES_LINK} className="font-medium underline underline-offset-4">Ligar a nota ao recebimento em Compras</Link> : null}
          </div>
        ) : null}
        {mismatch ? (
          <div className="flex items-start gap-2 rounded-md border border-border p-3">
            <Checkbox id="payable-accept-mismatch" checked={acceptMismatch} onCheckedChange={(value) => setAcceptMismatch(value === true)} className="mt-0.5" />
            <Label htmlFor="payable-accept-mismatch" className="font-normal">Confirmo lançar com valor diferente do total da nota</Label>
          </div>
        ) : null}
      </div>
      <DialogFooter>
        {problem?.homologation ? (
          <Button type="button" onClick={onClose}>Fechar</Button>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
            <Button type="button" disabled={!ready || create.isPending} aria-busy={create.isPending} onClick={() => void confirm()}>
              {create.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Lançar conta a pagar
            </Button>
          </>
        )}
      </DialogFooter>
    </>
  );
}

/** A diferença entre o total da nota e a soma das parcelas, em reais, dizendo para que lado ela vai. */
function differenceText(noteTotalCents: number, payableTotalCents: number): string {
  const gap = noteTotalCents - payableTotalCents;
  if (gap === 0) return brl(0);
  return gap > 0 ? `${brl(gap)} a menos que a nota` : `${brl(-gap)} a mais que a nota`;
}

/** A conferência da soma que a pessoa vê (o servidor confere de novo): em reais, com o que falta ou passa. */
function sumMessage(invalidIndex: number, gap: number): string {
  if (invalidIndex !== -1) return `Confira o valor da parcela ${invalidIndex + 1} e o vencimento: o valor precisa ser maior que zero.`;
  if (gap === 0) return "A soma das parcelas fecha com o total da nota.";
  return gap > 0 ? `Faltam ${brl(gap)} para fechar com o total da nota.` : `Passa ${brl(-gap)} do total da nota.`;
}
