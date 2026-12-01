import type { MouseEvent } from "react";

/** Id do `<main>` do app (F1-B4). O mesmo nome do site público (B5). */
export const APP_MAIN_CONTENT_ID = "conteudo";

/**
 * "Pular para o conteúdo" (WCAG 2.4.1). Primeiro elemento focável do app: fica escondido até
 * receber foco pelo teclado e leva o foco direto ao `<main>`, sem atravessar cabeçalho e menu.
 *
 * O foco é movido por código (e não só pela âncora): numa SPA a âncora sozinha muda o endereço e
 * nem todo navegador entrega o foco ao alvo.
 */
export function SkipLink() {
  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    const target = document.getElementById(APP_MAIN_CONTENT_ID);
    if (!target) return;
    event.preventDefault();
    target.focus();
    target.scrollIntoView?.({ block: "start" });
  }

  return (
    <a
      href={`#${APP_MAIN_CONTENT_ID}`}
      onClick={handleClick}
      className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:inline-flex focus:min-h-11 focus:items-center focus:rounded-lg focus:bg-background focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-foreground focus:shadow-lg"
    >
      Pular para o conteúdo
    </a>
  );
}
