import { useRef, useState } from "react";

import { makeIdempotencyKey } from "@/lib/idempotency";

import { transportErrorInfo, type EventOutcome, type TransportErrorInfo } from "./api";

interface FlowOptions<P extends { previewHash: string }, R> {
  /** Muda quando o que a pessoa digitou muda: a prévia conferida deixa de valer e é preciso conferir de novo. */
  fingerprint: string;
  loadPreview: () => Promise<P>;
  confirm: (preview: P, idempotencyKey: string) => Promise<R>;
  prefix: string;
}

/**
 * Evento com prévia (encerrar, incluir condutor, incluir NF-e): conferir no servidor → confirmar com o `previewHash`.
 * A chave de idempotência nasce a cada prévia e vale para toda tentativa de confirmar ELA (clique duplo, rede que caiu);
 * prévia nova (inclusive depois de "prévia vencida") = chave nova.
 */
export function useEventFlow<P extends { previewHash: string }, R>({ fingerprint, loadPreview, confirm, prefix }: FlowOptions<P, R>) {
  const [loaded, setLoaded] = useState<{ preview: P; fingerprint: string } | null>(null);
  const [result, setResult] = useState<R | null>(null);
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const keyRef = useRef(makeIdempotencyKey(prefix));
  const busyRef = useRef(false);
  const preview = loaded && loaded.fingerprint === fingerprint ? loaded.preview : null;

  const check = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    setChecking(true);
    try {
      const next = await loadPreview();
      keyRef.current = makeIdempotencyKey(prefix);
      setLoaded({ preview: next, fingerprint });
    } catch (error) {
      setLoaded(null);
      setProblem(transportErrorInfo(error));
    } finally {
      busyRef.current = false;
      setChecking(false);
    }
  };

  const confirmNow = async () => {
    if (busyRef.current || !preview) return;
    busyRef.current = true;
    setProblem(null);
    setConfirming(true);
    try {
      setResult(await confirm(preview, keyRef.current));
    } catch (error) {
      const info = transportErrorInfo(error);
      if (info.stale) setLoaded(null);
      setProblem(info);
    } finally {
      busyRef.current = false;
      setConfirming(false);
    }
  };

  return { preview, result, problem, checking, confirming, check, confirmNow };
}

export type EventFlow<P extends { previewHash: string }, R> = ReturnType<typeof useEventFlow<P, R>>;

/** Frase do resultado de um evento: só afirma o que o servidor devolveu; sem resposta final diz que a autoridade ainda não confirmou. */
export function outcomeText(outcome: EventOutcome, texts: { done: string; rejected: string; waiting: string }): string {
  if (outcome.status === "registrado") return texts.done;
  if (outcome.status === "rejeitado") return `${texts.rejected}${outcome.rejection ? ` Motivo da autoridade: ${outcome.rejection.message}` : ""}`;
  return texts.waiting;
}
