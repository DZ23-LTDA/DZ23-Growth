/**
 * Skip-link do site público (F1-B5, WCAG 2.4.1). Primeiro elemento focável da
 * página: invisível até receber foco pelo teclado, leva direto ao `<main
 * id="conteudo" tabIndex={-1}>` sem atravessar o cabeçalho.
 */
export const PUBLIC_MAIN_CONTENT_ID = "conteudo";

export function PublicSkipLink() {
  return (
    <a
      href={`#${PUBLIC_MAIN_CONTENT_ID}`}
      className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:inline-flex focus:min-h-11 focus:items-center focus:rounded-lg focus:bg-white focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-dz23-blue focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-dz23-blue"
    >
      Pular para o conteúdo
    </a>
  );
}
