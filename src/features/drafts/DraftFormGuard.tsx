import { useContext, useEffect, useRef } from "react";
import { UNSAFE_DataRouterContext, useBlocker } from "react-router";

import { DiscardChangesDialog } from "@/components/ds/DiscardChangesDialog";
import { Button } from "@/components/ui/button";

import type { DraftForm } from "./useDraftForm";

interface GuardProps {
  form: Pick<DraftForm<unknown>, "isDirty" | "active" | "requestClose" | "confirmation">;
}

function RouteLeaveBlocker({ form }: GuardProps) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    form.active && form.isDirty && (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search),
  );
  const { requestClose } = form;
  // Cada bloqueio é tratado uma vez só. Depois do "Descartar", o formulário fica limpo e esta
  // tela ainda renderiza uma vez com o bloqueio antigo; sem a marca, `proceed()` seria chamado de
  // novo e o router acusa transição inválida.
  const handledRef = useRef(false);

  useEffect(() => {
    if (blocker.state !== "blocked") {
      handledRef.current = false;
      return;
    }
    if (handledRef.current) return;
    handledRef.current = true;
    requestClose(() => blocker.proceed(), () => blocker.reset());
  }, [blocker, requestClose]);

  return null;
}

/**
 * Coloca na tela o "Descartar edições?" de um `useDraftForm` e segura a troca de rota (`useBlocker`)
 * enquanto houver mudança não salva. Fora de um data router (testes, telas isoladas) só o diálogo.
 */
export function DraftFormGuard({ form }: GuardProps) {
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  return (
    <>
      {dataRouter ? <RouteLeaveBlocker form={form} /> : null}
      <DiscardChangesDialog
        open={form.confirmation.open}
        onKeepEditing={form.confirmation.keepEditing}
        onDiscard={form.confirmation.discard}
      />
    </>
  );
}

/** Faixa "Recuperamos o que você estava preenchendo · Descartar". */
export function DraftRestoredNotice({ form }: { form: Pick<DraftForm<unknown>, "hasRestoredDraft" | "discardDraft"> }) {
  if (!form.hasRestoredDraft) return null;
  return (
    <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground">
      <span>Recuperamos o que você estava preenchendo</span>
      <Button type="button" variant="link" size="sm" className="h-auto p-0" aria-label="Descartar rascunho recuperado" onClick={form.discardDraft}>
        Descartar
      </Button>
    </div>
  );
}
