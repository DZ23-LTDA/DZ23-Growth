import { useSyncExternalStore } from "react";

import { connection } from "./offline/device";

/**
 * F5-D7 (ADR-0008 §2.7): estado "Sem internet" do caixa, DETECTADO — falha de envio por rede/tempo esgotado (8 s) ou
 * `navigator.onLine` falso; volta quando uma resposta chega. Não existe interruptor manual (o antigo `setOfflineMode` some da
 * tela; a L1 remove o código).
 */
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Uma resposta chegou (`down = false`) ou o envio caiu por rede (`down = true`). Avisa a tela só quando muda. */
export function markConnection(down: boolean): void {
  const before = connection.isOffline();
  if (down) connection.markDown();
  else connection.markUp();
  if (connection.isOffline() !== before) notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

/** `true` quando o caixa está sem internet (detectado). */
export function useOffline(): boolean {
  return useSyncExternalStore(subscribe, () => connection.isOffline(), () => false);
}
