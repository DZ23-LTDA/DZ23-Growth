import { Search } from "lucide-react";

import { openCommandPalette } from "@/features/search/command-palette-events";

/**
 * Campo de busca do cabeçalho (F1-G2).
 *
 * Não busca sozinho: abre a paleta única (a mesma do Ctrl+K), que procura registros no servidor,
 * ações "Novo" e telas. Ao fechar a paleta, o foco volta para cá.
 */
export function TopbarSearch() {
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/u.test(navigator.platform ?? "");
  const shortcut = isMac ? "⌘K" : "Ctrl K";
  return (
    <button
      type="button"
      onClick={openCommandPalette}
      aria-haspopup="dialog"
      // WCAG 2.5.3: o nome é o próprio texto visível, atalho incluído.
      aria-label={`Buscar no sistema: clientes, produtos, vendas… ${shortcut}`}
      aria-keyshortcuts={isMac ? "Meta+K" : "Control+K"}
      className="flex h-10 w-10 shrink-0 items-center justify-center gap-2 rounded-md bg-secondary text-sm text-muted-foreground outline-none transition-colors hover:bg-secondary/80 focus-visible:ring-2 focus-visible:ring-ring md:w-full md:max-w-xl md:justify-start md:px-3"
    >
      <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="hidden truncate md:inline">Buscar no sistema: clientes, produtos, vendas…</span>
      <kbd className="ml-auto hidden rounded border border-border bg-background px-1.5 py-0.5 font-sans text-[11px] text-muted-foreground lg:inline">
        {shortcut}
      </kbd>
    </button>
  );
}
