import { useSyncExternalStore } from "react";

/**
 * Corte único do design system entre tela larga e estreita (F1-B2, F1-I3): a partir de 640 px
 * cabem tabela e grade; abaixo, a mesma informação vira lista/blocos em coluna — nada de rolagem
 * lateral em telefone. Usado pela `DataTable` e por toda grade larga (ex.: matriz de permissões).
 */
export const WIDE_LAYOUT_QUERY = "(min-width: 640px)";

function hasMatchMedia() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function";
}

function subscribe(onChange: () => void) {
  if (!hasMatchMedia()) return () => {};
  const mql = window.matchMedia(WIDE_LAYOUT_QUERY);
  mql.addEventListener?.("change", onChange);
  return () => mql.removeEventListener?.("change", onChange);
}

function getSnapshot() {
  return hasMatchMedia() ? window.matchMedia(WIDE_LAYOUT_QUERY).matches : true;
}

/** `true` em tela de 640 px ou mais (ou sem `matchMedia`); `false` em telefone. */
export function useWideLayout(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => true);
}
