import { Loader2, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useEstablishmentZone } from "../establishment-zone";
import { EventSendingInfo } from "../EventSendingInfo";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { ActionSummary } from "./ActionSummary";
import { detailErrorInfo, type CorrectionChange, type CorrectionPreview, type CorrectionResult, type DetailErrorInfo } from "./api";
import { useCorrectionPreview, useDebouncedValue, useSendCorrection } from "./hooks";
import { dateTimeBr, noteHeading } from "./labels";

import type { FiscalDocument } from "../api";

/** Espera depois da última tecla antes de pedir a prévia (o `previewHash` depende do texto). */
const PREVIEW_DELAY_MS = 350;

interface ChangeRow {
  group: string;
  field: string;
  value: string;
  itemNumber: string;
}

const EMPTY_ROW: ChangeRow = { group: "", field: "", value: "", itemNumber: "" };

/** Só as correções preenchidas (grupo, campo e valor); o número do item é opcional. */
function completeChanges(rows: readonly ChangeRow[]): CorrectionChange[] {
  return rows
    .filter((row) => row.group.trim() && row.field.trim() && row.value.trim())
    .map((row) => ({
      group: row.group.trim(),
      field: row.field.trim(),
      value: row.value.trim(),
      ...(/^\d{1,4}$/u.test(row.itemNumber.trim()) ? { itemNumber: Number(row.itemNumber.trim()) } : {}),
    }));
}

const MISSING_LABEL = new Intl.ListFormat("pt-BR", { style: "long", type: "conjunction" });

/** Linhas começadas e não terminadas (falta grupo, campo ou novo valor): a carta não segue com elas nem as descarta em silêncio. */
function incompleteRows(rows: readonly ChangeRow[]): Array<{ index: number; message: string }> {
  const found: Array<{ index: number; message: string }> = [];
  rows.forEach((row, index) => {
    const started = [row.group, row.field, row.value, row.itemNumber].some((text) => text.trim() !== "");
    if (!started) return;
    const missing = [
      ...(row.group.trim() ? [] : ["grupo"]),
      ...(row.field.trim() ? [] : ["campo"]),
      ...(row.value.trim() ? [] : ["novo valor"]),
    ];
    if (missing.length > 0) found.push({ index, message: `Correção ${index + 1} está incompleta: preencha ${MISSING_LABEL.format(missing)}.` });
    else if (row.itemNumber.trim() !== "" && !/^\d{1,4}$/u.test(row.itemNumber.trim())) found.push({ index, message: `Correção ${index + 1}: o item deve ser um número de até 4 dígitos (ou fique em branco).` });
  });
  return found;
}

export interface CorrectionLetterDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  document: FiscalDocument;
  recipientName: string;
  establishmentName: string;
}

/**
 * F4-I2 — carta de correção (CC-e). Tudo o que a regra exige vem da prévia do servidor: número da próxima carta, condição de
 * uso (literal do manual), limites do texto, o que a carta não corrige, cartas anteriores e avisos. A prévia é pedida de novo a
 * cada texto (o `previewHash` muda com ele) e a confirmação manda o hash do texto que está na tela.
 */
export function CorrectionLetterDialog({ open, onOpenChange, document, recipientName, establishmentName }: CorrectionLetterDialogProps) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Carta de correção</DialogTitle>
          <DialogDescription>Corrige dados que não mudam valor nem imposto. Nada é enviado até você confirmar.</DialogDescription>
        </DialogHeader>
        <CorrectionBody document={document} recipientName={recipientName} establishmentName={establishmentName} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

interface BodyProps {
  document: FiscalDocument;
  recipientName: string;
  establishmentName: string;
  onClose: () => void;
}

function CorrectionBody({ document, recipientName, establishmentName, onClose }: BodyProps) {
  const noteZone = useEstablishmentZone(document);
  const [text, setText] = useState("");
  const [rows, setRows] = useState<ChangeRow[]>([]);
  const [agreed, setAgreed] = useState(false);
  const [problem, setProblem] = useState<DetailErrorInfo | null>(null);
  const [result, setResult] = useState<CorrectionResult | null>(null);
  const [keeper] = useState(() => createIdempotencyKeeper("carta-correcao"));
  const busyRef = useRef(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const send = useSendCorrection(document.id);

  const changes = useMemo(() => completeChanges(rows), [rows]);
  const incomplete = useMemo(() => incompleteRows(rows), [rows]);
  const typed = JSON.stringify({ text: text.trim(), changes });
  const settled = useDebouncedValue(typed, PREVIEW_DELAY_MS);
  const preview = useCorrectionPreview(document.id, JSON.parse(settled) as { text: string; changes: CorrectionChange[] });
  const upToDate = settled === typed && !preview.isPlaceholderData && !preview.isFetching;

  useEffect(() => {
    if (problem) alertRef.current?.focus();
  }, [problem]);

  const submit = async (data: CorrectionPreview) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    const body = { text: text.trim(), previewHash: data.previewHash, ...(changes.length > 0 ? { changes } : {}) };
    try {
      setResult(await send.mutateAsync({ ...body, idempotencyKey: keeper.keyFor(data.previewHash) }));
    } catch (error) {
      const info = detailErrorInfo(error);
      setProblem(info);
      if (info.stale) {
        // Prévia vencida: o servidor mudou (outra carta, nota alterada). Refaz a prévia e pede a concordância de novo.
        setAgreed(false);
        void preview.refetch();
      }
    } finally {
      busyRef.current = false;
    }
  };

  if (preview.isPending) return <p role="status" className="text-sm text-muted-foreground">Consultando as regras da carta no servidor…</p>;

  if (preview.isError && !preview.data) {
    return (
      <>
        <div role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm font-medium text-danger">{detailErrorInfo(preview.error).message}</div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          <Button type="button" onClick={() => void preview.refetch()}>Tentar de novo</Button>
        </DialogFooter>
      </>
    );
  }

  const data = preview.data!;
  const action = data.nextSequence
    ? `Enviar a carta de correção nº ${data.nextSequence} da ${noteHeading(document.type, document.number, document.series)}`
    : `Carta de correção da ${noteHeading(document.type, document.number, document.series)}`;
  const summary = <ActionSummary action={action} document={document} recipientName={recipientName} establishmentName={establishmentName} />;

  if (result) {
    const registered = result.letter.state === "registrada";
    const pending = result.letter.state === "pendente";
    return (
      <>
        {summary}
        <div role="status" className="space-y-1 rounded-md border border-border bg-muted/40 p-3 text-sm">
          {registered ? (
            <>
              <p className="font-medium">Carta de correção nº {result.letter.sequence} registrada.</p>
              {result.letter.protocol ? <p>Protocolo {result.letter.protocol}{result.letter.registeredAt ? ` · ${dateTimeBr(result.letter.registeredAt, noteZone)}` : ""}</p> : null}
            </>
          ) : pending ? (
            <>
              <p className="font-medium">Carta de correção em andamento.</p>
              <p>{result.message ?? "O emissor ainda não devolveu a prova do evento."}</p>
            </>
          ) : (
            <p className="font-medium">A carta não foi registrada.{result.letter.rejection ? ` ${result.letter.rejection.message}` : ""}</p>
          )}
        </div>
        {result.sequenceDivergence ? (
          <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            Atenção: o emissor numerou esta carta como {result.sequenceDivergence.provider} e o DZ23 esperava {result.sequenceDivergence.expected}. As próximas cartas ficam bloqueadas até a conferência.
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          {pending ? <Button type="button" disabled={send.isPending} onClick={() => void submit(data)}>Consultar de novo</Button> : null}
        </DialogFooter>
      </>
    );
  }

  const limits = data.textLimits;
  const length = text.trim().length;
  const sizeOk = length >= limits.min && length <= limits.max;
  const canSend = data.allowed && upToDate && !data.textProblem && !data.changesProblem && sizeOk && agreed && (!data.requiresChanges || changes.length > 0) && incomplete.length === 0 && !send.isPending;

  return (
    <>
      <div className="space-y-4 text-sm">
        {summary}
        {!data.allowed ? (
          <p className="rounded-md border border-warning/40 bg-warning/10 p-3">{data.reason ?? "Esta nota não aceita carta de correção agora."}</p>
        ) : (
          <>
            {data.nextSequence ? <p>Esta será a carta nº {data.nextSequence} de {data.maxSequence} permitidas.</p> : null}
            {data.conditionOfUse ? (
              <section aria-label="Condição de uso" className="space-y-1 rounded-md border border-border p-3">
                <h3 className="font-semibold">Condição de uso</h3>
                <p className="break-words">{data.conditionOfUse.text}</p>
                <p className="text-xs text-muted-foreground">Fonte: {data.conditionOfUse.source}</p>
              </section>
            ) : null}
            {data.forbidden.length > 0 ? (
              <section className="space-y-1">
                <h3 className="font-semibold">A carta não pode corrigir</h3>
                <ul className="list-disc space-y-0.5 pl-5">
                  {data.forbidden.map((item) => <li key={item.id}>{item.text}</li>)}
                </ul>
              </section>
            ) : null}
            <p className="text-muted-foreground">{data.consolidationNotice}</p>
            {data.previousLetters.length > 0 ? (
              <section className="space-y-1">
                <h3 className="font-semibold">Cartas anteriores</h3>
                <ul className="space-y-1">
                  {data.previousLetters.map((letter) => (
                    <li key={letter.id} className="break-words rounded-md border border-border p-2">
                      <span className="font-medium">Carta nº {letter.sequence}</span> — {letter.text}
                      <EventSendingInfo sending={letter.sending} />
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <Field label={`Texto da correção (de ${limits.min} a ${limits.max} caracteres)`}>
              <Textarea value={text} rows={4} maxLength={limits.max} aria-describedby="carta-contagem" onChange={(event) => setText(event.target.value)} />
            </Field>
            <p id="carta-contagem" className="text-xs text-muted-foreground">{length} de {limits.max} caracteres</p>
            {data.textProblem ? <p className="text-danger">{data.textProblem}</p> : null}
            {data.warnings.length > 0 ? (
              <ul aria-label="Avisos sobre o texto" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3">
                {data.warnings.map((warning) => <li key={`${warning.kind}-${warning.match}`}>{warning.message}</li>)}
              </ul>
            ) : null}
            {data.requiresChanges ? (
              <ChangesEditor rows={rows} onChange={setRows} problem={data.changesProblem} incomplete={incomplete} />
            ) : null}
            <div className="flex items-start gap-2">
              <Checkbox id="carta-concordo" checked={agreed} onCheckedChange={(value) => setAgreed(value === true)} className="mt-0.5" />
              <Label htmlFor="carta-concordo" className="font-normal">Li e concordo com a condição de uso acima.</Label>
            </div>
            <p className="rounded-md border border-border bg-muted/40 p-3">
              A carta registrada não pode ser apagada nem desfeita; para mudar, é preciso enviar outra carta que consolide as correções.
            </p>
          </>
        )}
        {problem ? (
          <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <p className="font-medium">{problem.message}</p>
            {problem.uncertain ? <p className="text-foreground">Não deu para confirmar se o pedido chegou. Tentar de novo é seguro: a chave é a mesma.</p> : null}
            {problem.stale ? <p className="text-foreground">A prévia foi atualizada com o que mudou. Confira o resumo e marque a condição de uso de novo para enviar.</p> : null}
          </div>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        {data.allowed ? (
          <Button type="button" disabled={!canSend} aria-busy={send.isPending} onClick={() => void submit(data)}>
            {send.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Enviar carta de correção
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}

interface ChangesEditorProps {
  rows: ChangeRow[];
  onChange: (rows: ChangeRow[]) => void;
  problem: string | null;
  incomplete: ReadonlyArray<{ index: number; message: string }>;
}

/** CT-e e CT-e OS: a carta leva as correções estruturadas (grupo, campo, novo valor e, se for o caso, o item). */
function ChangesEditor({ rows, onChange, problem, incomplete }: ChangesEditorProps) {
  const patch = (index: number, next: Partial<ChangeRow>) => onChange(rows.map((row, position) => (position === index ? { ...row, ...next } : row)));
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">Campos a corrigir</h3>
      <p className="text-muted-foreground">Este modelo exige dizer o grupo, o campo e o novo valor de cada correção.</p>
      {rows.map((row, index) => {
        const warning = incomplete.find((item) => item.index === index)?.message;
        return (
        <fieldset key={index} aria-describedby={warning ? `carta-linha-${index}` : undefined} className="grid gap-2 rounded-md border border-border p-3 sm:grid-cols-2">
          <legend className="px-1 font-medium">Correção {index + 1}</legend>
          <Field label="Grupo"><Input value={row.group} maxLength={40} onChange={(event) => patch(index, { group: event.target.value })} /></Field>
          <Field label="Campo"><Input value={row.field} maxLength={40} onChange={(event) => patch(index, { field: event.target.value })} /></Field>
          <Field label="Novo valor" className="sm:col-span-2"><Input value={row.value} maxLength={1000} onChange={(event) => patch(index, { value: event.target.value })} /></Field>
          <Field label="Item (opcional)"><Input value={row.itemNumber} inputMode="numeric" maxLength={4} onChange={(event) => patch(index, { itemNumber: event.target.value })} /></Field>
          <div className="flex items-end">
            <Button type="button" variant="outline" size="sm" onClick={() => onChange(rows.filter((_, position) => position !== index))}>
              <Trash2 className="mr-1.5 size-4" aria-hidden="true" />
              Remover correção
            </Button>
          </div>
          {warning ? <p id={`carta-linha-${index}`} className="text-danger sm:col-span-2">{warning}</p> : null}
        </fieldset>
        );
      })}
      {problem ? <p className="text-danger">{problem}</p> : null}
      <Button type="button" variant="outline" size="sm" onClick={() => onChange([...rows, EMPTY_ROW])}>
        <Plus className="mr-1.5 size-4" aria-hidden="true" />
        Adicionar correção
      </Button>
    </section>
  );
}
