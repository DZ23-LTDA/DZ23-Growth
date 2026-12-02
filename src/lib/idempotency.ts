/**
 * F2-FIX5 — chave de idempotência estável por operação.
 *
 * Se a resposta do servidor se perde depois de gravar (rede, tempo esgotado) e a pessoa clica de
 * novo, a nova tentativa precisa levar a MESMA chave para o servidor devolver o registro já gravado
 * em vez de gravar outro. A chave só muda quando a operação muda (outro carrinho, outro valor) ou
 * depois do sucesso (`reset`).
 */
export function makeIdempotencyKey(prefix = "op"): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

export interface IdempotencyKeeper {
  /** Mesma chave para a mesma "impressão" da operação; chave nova quando ela muda. */
  keyFor(fingerprint: string): string;
  /** Esquece a chave (depois do sucesso ou ao abandonar a operação). */
  reset(): void;
}

export function createIdempotencyKeeper(prefix: string): IdempotencyKeeper {
  let current: { fingerprint: string; key: string } | null = null;
  return {
    keyFor(fingerprint) {
      if (!current || current.fingerprint !== fingerprint) {
        current = { fingerprint, key: makeIdempotencyKey(prefix) };
      }
      return current.key;
    },
    reset() {
      current = null;
    },
  };
}
