import { useEffect, useRef, type ReactNode } from "react";

import { CertificateRemovalNext } from "../CertificateRemovalNext";
import { IssueGapsList } from "../issue/IssueGapsList";

import type { TransportErrorInfo } from "./api";

/** Classe dos selects e campos nativos usados nos formulários de transporte (mesma dos demais campos). */
export const FIELD_ERROR_CLASS = "text-xs text-danger";

/**
 * Problema de uma ação: leva o foco para a mensagem (teclado e leitor de tela), mostra a regra do leiaute com a fonte, o que
 * falta para o cálculo e avisa quando repetir é seguro (rede caiu: a chave é a mesma).
 */
export function TransportProblemAlert({ info, itemLabels, children }: { info: TransportErrorInfo; itemLabels?: Record<string, string>; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [info]);
  return (
    <div ref={ref} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <p className="font-medium">{info.message}</p>
      {info.problems.length > 0 ? (
        <ul aria-label="O que está fora da regra" className="list-disc space-y-1 pl-5 text-foreground">
          {info.problems.map((problem, index) => (
            <li key={`${problem.field}-${index}`} className="break-words">
              {problem.problem}
              {problem.source ? <span className="block text-xs text-muted-foreground">Fonte: {problem.source}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {info.gaps.length > 0 ? <IssueGapsList gaps={info.gaps} itemLabels={itemLabels} /> : null}
      {info.certificateRemovalPending ? <CertificateRemovalNext /> : null}
      {info.uncertain ? <p className="text-foreground">Não deu para confirmar se o pedido chegou. Tentar de novo é seguro: a chave é a mesma.</p> : null}
      {children}
    </div>
  );
}

/** Texto curto de uma linha de dados (rótulo e valor), para os resumos das prévias e das listas. */
export function SummaryRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}
