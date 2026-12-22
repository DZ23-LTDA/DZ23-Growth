import { useRef } from "react";

/** Chave de idempotência do pedido (16–128 caracteres, como o servidor exige). */
export function newIdempotencyKey(prefix: string): string {
  const random = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${random}`;
}

/**
 * Uma chave por pedido: repetir o MESMO pedido depois de um erro (queda de rede, timeout) reaproveita a chave, e o
 * servidor devolve o que já gravou em vez de lançar em dobro; mudou qualquer campo, é outro pedido e nasce outra chave.
 */
export function useAttemptKey(prefix: string) {
  const attempt = useRef<{ signature: string; key: string } | null>(null);
  return {
    keyFor(signature: string): string {
      if (attempt.current?.signature === signature) return attempt.current.key;
      const key = newIdempotencyKey(prefix);
      attempt.current = { signature, key };
      return key;
    },
    reset(): void {
      attempt.current = null;
    },
  };
}
