import { useRef } from "react";

type AutoFocusHandler = (event: Event) => void;

/**
 * Devolução de foco de toda janela do Radix (painel, diálogo, gaveta, aviso).
 *
 * O Radix só devolve o foco ao `Trigger`. As nossas janelas são abertas pela página (`open`), sem `Trigger`, e o foco
 * se perdia no `body`. Aqui o elemento focado na abertura é guardado e recebe o foco de volta; se ele saiu da tela ou
 * está desligado, o foco vai para a janela que continua aberta por baixo ou, sem nenhuma, para o conteúdo da página.
 * A tela que trata o próprio foco continua mandando: com o `preventDefault` ou já tendo levado o foco a outro lugar.
 */
export function useReturnFocus(own: { onOpenAutoFocus?: AutoFocusHandler; onCloseAutoFocus?: AutoFocusHandler } = {}) {
  const origin = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus(event: Event) {
      origin.current = originOf(document.activeElement);
      own.onOpenAutoFocus?.(event);
    },
    onCloseAutoFocus(event: Event) {
      const target = origin.current;
      origin.current = null;
      own.onCloseAutoFocus?.(event);
      if (event.defaultPrevented) return;
      const active = document.activeElement;
      const movedByScreen = active !== null && active !== document.body && !active.contains(target);
      if (movedByScreen || takesFocus(target) || takesFocus(windowBelow()) || takesFocus(document.querySelector<HTMLElement>("main[tabindex]"))) {
        event.preventDefault();
      }
    },
  };
}

/** Quem abriu por um item de menu volta ao botão do menu: o item some junto com ele. */
function originOf(active: Element | null): HTMLElement | null {
  const menuButton = active?.closest('[role="menu"]')?.getAttribute("aria-labelledby");
  const origin = menuButton ? document.getElementById(menuButton) : active;
  return origin instanceof HTMLElement && origin !== document.body ? origin : null;
}

function takesFocus(target: HTMLElement | null | undefined): boolean {
  if (!target?.isConnected) return false;
  target.focus();
  return document.activeElement === target;
}

function windowBelow(): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')].at(-1);
}
