/**
 * Abrir a paleta de qualquer lugar (campo do topo, botão "Novo") sem estado global.
 *
 * A paleta guarda o próprio estado (aberta, termo, resultados) dentro do componente: quando a
 * troca de empresa desmonta a árvore (F1-E2), tudo some junto. Um estado global sobreviveria à
 * troca e poderia reabrir a paleta com o termo da empresa anterior (risco 1).
 */
export const OPEN_COMMAND_PALETTE_EVENT = "dz23:command-palette-open";

export function openCommandPalette(): void {
  document.dispatchEvent(new CustomEvent(OPEN_COMMAND_PALETTE_EVENT));
}

/** Ctrl+K (Windows/Linux) ou Cmd+K (Mac). Ctrl+Alt+K não conta: no ABNT2 isso é AltGr. */
export function isCommandPaletteShortcut(event: KeyboardEvent): boolean {
  if (event.key !== "k" && event.key !== "K") return false;
  if (event.altKey || event.shiftKey) return false;
  return event.ctrlKey !== event.metaKey;
}
