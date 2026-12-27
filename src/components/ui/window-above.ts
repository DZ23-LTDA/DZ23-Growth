/**
 * Para o `onInteractOutside` de toda janela do Radix (painel, diálogo, gaveta): o clique dado num aviso aberto por cima dela não a fecha.
 *
 * O Radix só decide o "clicaram fora" quando o clique termina. Se ele fechou o aviso, a janela de baixo já voltou a ser a primeira da
 * pilha e trata o botão do aviso como fora dela. Só acontece quando o aviso não está na árvore React da janela.
 */
export function keepOpenForWindowAbove(event: Event): void {
  if (event.target instanceof Element && event.target.closest('[role="alertdialog"], [role="dialog"]')) event.preventDefault();
}
