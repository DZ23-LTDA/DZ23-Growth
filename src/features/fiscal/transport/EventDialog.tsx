import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

import type { EventFlow } from "./event-flow";
import { TransportProblemAlert } from "./shared";

interface EventDialogProps<P extends { previewHash: string }, R> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  flow: EventFlow<P, R>;
  /** Valida o que foi digitado; só então a prévia é pedida ao servidor. */
  onCheck: () => void;
  confirmLabel: string;
  resultLabel: string;
  /** Campos da ação. */
  children: ReactNode;
  previewView: (preview: P) => ReactNode;
  resultView: (result: R) => ReactNode;
}

/** Janela de um evento com prévia: campos, prévia do servidor, confirmação, resultado e erros — com foco e rótulos para teclado e leitor de tela. */
export function EventDialog<P extends { previewHash: string }, R>({
  open, onOpenChange, title, description, flow, onCheck, confirmLabel, resultLabel, children, previewView, resultView,
}: EventDialogProps<P, R>) {
  if (!open) return null;
  const { preview, result, problem, checking, confirming } = flow;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {result ? (
          <>
            <div role="status" aria-label={resultLabel} className="rounded-md border border-border bg-muted/40 p-3 text-sm">{resultView(result)}</div>
            <DialogFooter><Button type="button" onClick={() => onOpenChange(false)}>Fechar</Button></DialogFooter>
          </>
        ) : (
          <>
            <div className="space-y-4 text-sm">
              {children}
              {preview ? <section aria-label="Prévia do servidor" className="space-y-1 rounded-md border border-border p-3">{previewView(preview)}</section> : null}
              {problem ? (
                <TransportProblemAlert info={problem}>
                  {problem.stale ? <Button type="button" size="sm" variant="outline" onClick={() => void flow.check()}>Conferir de novo</Button> : null}
                </TransportProblemAlert>
              ) : null}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Voltar</Button>
              {preview ? (
                <Button type="button" disabled={confirming} aria-busy={confirming} onClick={() => void flow.confirmNow()}>
                  {confirming ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                  {confirmLabel}
                </Button>
              ) : (
                <Button type="button" disabled={checking} aria-busy={checking} onClick={onCheck}>
                  {checking ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                  Conferir
                </Button>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
