import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { FiscalEnvironmentSeal } from "../FiscalStatusBadge";
import { brl, dateBr } from "../format";

import { receivedErrorInfo, type ManifestKind, type ManifestOutcome, type ManifestPreview, type ReceivedErrorInfo, type ReceivedNote } from "./api";
import { useManifest, useManifestPreview } from "./hooks";
import { MANIFEST_CONFIRM, MANIFEST_TITLES, cnpjText, isConclusive } from "./labels";

/** Limites da justificativa quando o servidor não os informa (leiaute NT 2020.001: 15 a 255 caracteres). O servidor confere de novo. */
const DEFAULT_LIMITS = { min: 15, max: 255 } as const;

export interface ManifestDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  note: ReceivedNote;
  kind: ManifestKind;
  establishmentName: string | null;
}

/**
 * F4-I4 — manifestação do destinatário da NF-e recebida (ciência, confirmação, desconhecimento, operação não realizada).
 * Mostra a prévia do servidor (evento, prazo com a fonte e consequências) e só envia depois da confirmação, com o `previewHash`.
 * As três manifestações conclusivas não se desfazem: pedem que a pessoa marque que entendeu; "não realizada" exige a justificativa.
 * A chave de idempotência nasce com a prévia e é a mesma em toda tentativa do mesmo pedido (clique duplo, rede que caiu, 202).
 */
export function ManifestDialog({ open, onOpenChange, note, kind, establishmentName }: ManifestDialogProps) {
  const [nonce, setNonce] = useState(0);
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{MANIFEST_TITLES[kind]}</DialogTitle>
          <DialogDescription>Confira o resumo. Nada é enviado até você confirmar.</DialogDescription>
        </DialogHeader>
        <ManifestBody
          key={nonce}
          nonce={nonce}
          note={note}
          kind={kind}
          establishmentName={establishmentName}
          onClose={() => onOpenChange(false)}
          onRefreshPreview={() => setNonce((value) => value + 1)}
        />
      </DialogContent>
    </Dialog>
  );
}

interface BodyProps {
  nonce: number;
  note: ReceivedNote;
  kind: ManifestKind;
  establishmentName: string | null;
  onClose: () => void;
  onRefreshPreview: () => void;
}

function ManifestBody({ nonce, note, kind, establishmentName, onClose, onRefreshPreview }: BodyProps) {
  const preview = useManifestPreview(note.id, kind, nonce);
  const manifest = useManifest(note.id);
  const [keeper] = useState(() => createIdempotencyKeeper("manifestar-nota"));
  const busyRef = useRef(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const [justification, setJustification] = useState("");
  const [understood, setUnderstood] = useState(false);
  const [problem, setProblem] = useState<ReceivedErrorInfo | null>(null);
  const [outcome, setOutcome] = useState<ManifestOutcome | null>(null);

  useEffect(() => {
    if (problem) alertRef.current?.focus();
  }, [problem]);

  const confirm = async (data: ManifestPreview) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    const text = justification.trim();
    try {
      const result = await manifest.mutateAsync({
        kind,
        previewHash: data.previewHash,
        idempotencyKey: keeper.keyFor(`${data.previewHash}|${kind}|${text}`),
        ...(data.requiresJustification ? { justification: text } : {}),
      });
      setOutcome(result);
    } catch (error) {
      setProblem(receivedErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  if (outcome?.manifestation.result === "registrado") {
    const protocol = outcome.manifestation.protocol;
    return (
      <>
        <p role="status" className="rounded-md border border-border bg-muted/40 p-3 text-sm">
          {protocol ? `Manifestação registrada. Protocolo ${protocol}.` : "Manifestação registrada."}
        </p>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  if (preview.isPending) return <p role="status" className="text-sm text-muted-foreground">Consultando o prazo e as consequências no servidor…</p>;

  if (preview.isError) {
    const info = receivedErrorInfo(preview.error);
    return (
      <>
        <div role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm font-medium text-danger">{info.message}</div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          <Button type="button" onClick={() => void preview.refetch()}>Tentar de novo</Button>
        </DialogFooter>
      </>
    );
  }

  const data = preview.data;
  const limits = data.justification ?? DEFAULT_LIMITS;
  const length = justification.trim().length;
  const justificationOk = !data.requiresJustification || (length >= limits.min && length <= limits.max);
  const conclusive = isConclusive(kind);
  const ready = justificationOk && (!conclusive || understood);
  const issuer = note.issuerName ?? cnpjText(note.issuerCnpj);

  return (
    <>
      <div className="space-y-4 text-sm">
        <div role="group" aria-label="Resumo da ação" className="space-y-2 rounded-md border border-border p-3">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            <dt className="text-muted-foreground">Ação</dt>
            <dd className="break-words font-medium">{`${MANIFEST_TITLES[kind]} da NF-e de ${issuer}`}</dd>
            <dt className="text-muted-foreground">Valor da nota</dt>
            <dd className="tabular-nums">{note.totalCents === null ? "Não informado" : brl(note.totalCents)}</dd>
            <dt className="text-muted-foreground">Emitente</dt>
            <dd className="break-words">{issuer}</dd>
            <dt className="text-muted-foreground">Estabelecimento</dt>
            <dd className="break-words">{establishmentName ?? "Estabelecimento da nota"}</dd>
          </dl>
          <FiscalEnvironmentSeal environment={note.environment} />
        </div>

        <div className="space-y-0.5">
          {data.dueDate ? <p className="font-medium">{`Prazo para manifestar: até ${dateBr(data.dueDate)}`}</p> : <p>O DZ23 não tem um prazo conferido para esta manifestação.</p>}
          <p className="text-xs text-muted-foreground">{`Fonte: ${data.deadlineSource}`}</p>
          <p className="text-xs text-muted-foreground">{`Evento ${data.eventType}, sequência ${data.sequence}.`}</p>
        </div>

        {data.consequences.length > 0 ? (
          <ul aria-label="Consequências" className="list-disc space-y-1 pl-5">
            {data.consequences.map((line) => <li key={line}>{line}</li>)}
          </ul>
        ) : null}

        {data.allowed ? (
          <>
            {data.requiresJustification ? (
              <>
                <Field label={`Justificativa da operação não realizada (de ${limits.min} a ${limits.max} caracteres)`}>
                  <Textarea value={justification} maxLength={limits.max} rows={3} aria-describedby="manifestacao-contagem" onChange={(event) => setJustification(event.target.value)} />
                </Field>
                <p id="manifestacao-contagem" className="text-xs text-muted-foreground">{length} de {limits.max} caracteres</p>
              </>
            ) : null}
            {conclusive ? (
              <label className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3">
                <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-primary" checked={understood} onChange={(event) => setUnderstood(event.target.checked)} />
                <span>Entendo que esta manifestação é conclusiva e não pode ser desfeita.</span>
              </label>
            ) : null}
          </>
        ) : (
          <p className="rounded-md border border-warning/40 bg-warning/10 p-3">{data.reason ?? "Esta manifestação não cabe nesta nota agora."}</p>
        )}

        {outcome ? <p role="status" className="rounded-md border border-warning/40 bg-warning/10 p-3">{pendingMessage(outcome)}</p> : null}
        {problem ? (
          <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <p className="font-medium">{problem.message}</p>
            {problem.uncertain ? <p className="text-foreground">Não deu para confirmar se o pedido chegou. Tentar de novo é seguro: a chave é a mesma.</p> : null}
            {problem.previewStale ? <Button type="button" size="sm" variant="outline" onClick={onRefreshPreview}>Ver a prévia de novo</Button> : null}
          </div>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        {data.allowed ? (
          <Button type="button" variant={conclusive ? "destructive" : "default"} disabled={!ready || manifest.isPending} aria-busy={manifest.isPending} onClick={() => void confirm(data)}>
            {manifest.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {MANIFEST_CONFIRM[kind]}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}

/** O servidor respondeu sem a prova do evento: a nota NÃO mudou. Só o resultado "registrado" vira "registrada" na tela. */
function pendingMessage(outcome: ManifestOutcome): string {
  const { result, rejection } = outcome.manifestation;
  if (result === "rejeitado") return `A autoridade recusou a manifestação${rejection?.message ? `: ${rejection.message}` : "."} A nota continua como estava.`;
  if (result === "nao_enviado") return "O pedido não chegou ao emissor. A nota não mudou; confira a conexão fiscal e tente de novo: a chave é a mesma.";
  return "O emissor ainda não devolveu a prova do evento. A nota não mudou. Tentar de novo é seguro: a chave do pedido é a mesma e nada é duplicado.";
}
