import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { dateBr } from "@/features/sales/sales-status";

import type { IssuedDocument } from "./api";
import { isPendingIssueStatus, useIssuedDocument } from "./hooks";
import { IssueSeal } from "./IssueSeal";
import { documentPath, noteTitle } from "./issue-labels";
import { IssueStatusPill } from "./LinkedNote";

/** Passados 60 s sem resposta final, a tela avisa que segue consultando (e segue, mais devagar). */
const SLOW_AFTER_MS = 60_000;

/**
 * F4-I3 — acompanha a nota depois de emitir, ao vivo: consulta a cada 2 s até 60 s e então diz que continua consultando.
 * Chave de acesso e protocolo só aparecem quando existem (nota autorizada).
 */
export function IssueProgress({ initial, onSettled }: { initial: IssuedDocument; onSettled?: () => void }) {
  const [slow, setSlow] = useState(false);
  const query = useIssuedDocument(initial.id, initial, slow);
  const document = query.data ?? initial;
  const pending = isPendingIssueStatus(document.status);
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;

  useEffect(() => {
    if (!pending) return undefined;
    const timer = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, [pending]);

  useEffect(() => {
    if (!pending) settledRef.current?.();
  }, [pending]);

  return (
    <section role="status" aria-label="Situação da nota" className="space-y-2 rounded-md border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{noteTitle(document.type, document.number, document.series)}</span>
        <IssueStatusPill status={document.status} />
        <IssueSeal environment={document.environment} />
      </div>
      {pending ? (
        <p className="text-muted-foreground">
          {slow
            ? "Está levando mais do que o normal; continuamos consultando: a nota atualiza aqui e na lista de notas assim que o emissor responder."
            : "Enviada ao emissor. Aguarde: a situação atualiza sozinha."}
        </p>
      ) : null}
      {pending && query.isError ? <p className="text-muted-foreground">Não conseguimos consultar agora; tentamos de novo em instantes.</p> : null}
      {document.status === "autorizada" ? (
        <dl className="grid gap-x-3 gap-y-1 sm:grid-cols-[auto_1fr]">
          {document.accessKey ? (
            <>
              <dt className="text-muted-foreground">Chave de acesso</dt>
              <dd className="break-all tabular-nums">{document.accessKey}</dd>
            </>
          ) : null}
          {document.protocol ? (
            <>
              <dt className="text-muted-foreground">Protocolo</dt>
              <dd className="break-all tabular-nums">{document.protocol}</dd>
            </>
          ) : null}
          {document.authorizedAt ? (
            <>
              <dt className="text-muted-foreground">Autorizada em</dt>
              <dd className="tabular-nums">{dateBr(document.authorizedAt)}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {document.status === "rejeitada" || document.status === "denegada" || document.status === "erro_envio" ? (
        <p className="break-words text-danger">
          {document.rejection?.message ?? "O emissor não aceitou a nota. Abra a nota para ver o motivo e corrigir."}
        </p>
      ) : null}
      <Link to={documentPath(document.id)} className="inline-block font-medium text-foreground underline underline-offset-2">
        Abrir a nota
      </Link>
    </section>
  );
}