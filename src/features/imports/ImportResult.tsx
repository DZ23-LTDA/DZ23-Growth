import { useMutation } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Loader2, Undo2 } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

import { importErrorMessage, undoImport, type ImportCommitResult, type ImportTarget, type ImportUndoResult } from "./api";
import { TARGET_INFO } from "./fields";

const number = new Intl.NumberFormat("pt-BR");

export function Counter({ value, label, tone }: { value: number; label: string; tone?: "danger" | "warning" | "success" }) {
  const color = tone === "danger" ? "text-destructive" : tone === "warning" ? "text-warning" : tone === "success" ? "text-success" : "text-foreground";
  return (
    <li className="min-w-0 rounded-md border border-border bg-card p-3">
      <span className={`block text-2xl font-semibold tabular-nums ${color}`}>{number.format(value)}</span>
      <span className="block text-xs text-muted-foreground">{label}</span>
    </li>
  );
}

export interface ImportResultProps {
  batchId: string;
  target: ImportTarget;
  result: ImportCommitResult;
  /** Já desfeita (resultado salvo no lote). */
  undo: ImportUndoResult | null;
  canUndo: boolean;
  onUndone: (result: ImportUndoResult) => void;
  onRestart: () => void;
  /** Lote parcial ou com falha: gravar de novo o que faltou (o servidor retoma as linhas pendentes). */
  onRetry?: () => void;
  retrying?: boolean;
}

/**
 * F2-G7 — resultado da gravação e "Desfazer esta importação". Desfazer remove o que o lote criou e
 * ainda não foi usado; o que já tem venda (ou que o perfil não pode excluir) fica, e a tela diz
 * quantos e por quê. Atualização de cadastro existente não se desfaz (o histórico mostra o antes).
 */
export function ImportResult({ batchId, target, result, undo, canUndo, onUndone, onRestart, onRetry, retrying }: ImportResultProps) {
  const info = TARGET_INFO[target];
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const undoMutation = useMutation({
    mutationFn: () => undoImport(batchId),
    onSuccess: (data) => {
      setConfirming(false);
      setError(null);
      onUndone(data);
    },
    onError: (failure) => {
      setConfirming(false);
      setError(importErrorMessage(failure));
    },
  });

  const incomplete = result.status === "parcial" || result.status === "falhou";
  return (
    <div className="space-y-4">
      {incomplete ? (
        <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-foreground">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
          <span>
            {result.status === "falhou" ? "A importação não gravou. " : `A importação gravou só uma parte: ${number.format(result.failed)} linha(s) ficaram de fora. `}
            {result.failure?.message ?? "Tente de novo daqui a pouco."}
          </span>
        </div>
      ) : (
        <p className="flex items-start gap-2 text-sm text-foreground">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
          <span>Importação concluída. Os {info.plural} já aparecem na lista e na busca.</span>
        </p>
      )}

      <div role="group" aria-label="Resultado da importação">
        <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Counter value={result.created} label="criados" tone="success" />
          <Counter value={result.updated} label="atualizados" />
          <Counter value={result.skipped} label="pulados" />
          <Counter value={result.failed} label="não gravados" tone={result.failed > 0 ? "danger" : undefined} />
        </ul>
      </div>

      {error ? <p role="alert" className="text-sm font-medium text-destructive">{error}</p> : null}

      {undo ? (
        <section aria-label="Importação desfeita" className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">
          <p className="font-medium">Importação desfeita.</p>
          <p>
            {number.format(undo.removed)} {undo.removed === 1 ? "removido" : "removidos"}
            {" · "}
            {number.format(undo.kept)} {undo.kept === 1 ? "mantido" : "mantidos"}
          </p>
          {undo.keptReasons.length > 0 ? (
            <>
              <p className="text-muted-foreground">Ficaram no cadastro:</p>
              <ul className="list-disc space-y-1 pl-5">
                {undo.keptReasons.map((reason) => (
                  <li key={`${reason.rowNumber}-${reason.recordId}`} className="break-words">Linha {reason.rowNumber}: {reason.message}</li>
                ))}
              </ul>
            </>
          ) : null}
          {undo.updatedNotReverted > 0 ? (
            <p className="text-muted-foreground">
              {number.format(undo.updatedNotReverted)} cadastro(s) que a importação atualizou continuam com os dados novos: atualização não se desfaz (o histórico do cadastro mostra o antes).
            </p>
          ) : null}
        </section>
      ) : null}

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {incomplete && onRetry && !undo ? (
          <Button type="button" disabled={retrying} onClick={onRetry}>
            {retrying ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Gravar o que faltou
          </Button>
        ) : null}
        <Button asChild variant={incomplete ? "outline" : "default"}>
          <Link to={info.listPath}>Ver {info.plural}</Link>
        </Button>
        <Button type="button" variant="outline" onClick={onRestart}>Importar outra planilha</Button>
        {canUndo && !undo && result.status !== "falhou" ? (
          <Button type="button" variant="outline" disabled={undoMutation.isPending} onClick={() => setConfirming(true)}>
            {undoMutation.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Undo2 className="mr-2 size-4" aria-hidden="true" />}
            Desfazer esta importação
          </Button>
        ) : null}
      </div>

      <AlertDialog open={confirming} onOpenChange={(open) => { if (!undoMutation.isPending) setConfirming(open); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Desfazer esta importação?</AlertDialogTitle>
            <AlertDialogDescription>
              Os {info.plural} que esta importação criou saem das listas e da busca. Fica no cadastro o que já foi usado em venda, contrato ou kit,
              e o que seu perfil não pode excluir. Cadastros que ela atualizou continuam com os dados novos.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={undoMutation.isPending}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={undoMutation.isPending}
              onClick={(event) => {
                event.preventDefault();
                undoMutation.mutate();
              }}
            >
              Desfazer
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
