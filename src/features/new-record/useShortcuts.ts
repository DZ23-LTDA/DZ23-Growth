import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";

import { newRecordHref, newRecordTypeByKey, type NewRecordType } from "@/app/modules/shortcuts";

import { OPEN_NEW_RECORD_EVENT, type OpenNewRecordDetail } from "./openNewRecord";

/** Tempo para a segunda tecla depois do N. */
export const SHORTCUT_WINDOW_MS = 1500;

const START_KEY = "n";

/**
 * Campo onde a pessoa está digitando: input, textarea, select, área editável ou um componente
 * que se apresenta como caixa de texto / combobox. Atalho de uma tecla nunca dispara aqui.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select")) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (target.closest('[contenteditable]:not([contenteditable="false"])')) return true;
  return Boolean(target.closest('[role="textbox"], [role="combobox"], [role="searchbox"], [role="spinbutton"]'));
}

/**
 * Lugares onde a tecla pertence ao que está aberto: diálogo, menu, lista de opções. Um N C ali
 * levaria a pessoa para outra tela com o formulário pela metade.
 */
function isInsideOverlay(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'));
}

/** Qualquer modificador conta: Ctrl/Meta são do navegador, Alt também, e Ctrl+Alt é AltGr no ABNT2. */
function hasModifier(event: KeyboardEvent): boolean {
  return event.ctrlKey || event.metaKey || event.altKey || event.getModifierState?.("AltGraph") === true;
}

/**
 * Sequência N + letra (F1-G3, risco 5).
 *
 * - Só com o foco fora de campo editável e fora de diálogo/menu aberto.
 * - Nenhum modificador: nada de Alt+letra (Alt+D, Alt+F são do navegador no Windows) nem Ctrl+Alt.
 * - Janela de 1,5 s para a segunda tecla.
 * - `enabled` falso (preferência "Atalhos de uma tecla" desligada, WCAG 2.1.4): não escuta nada.
 *   Ctrl+K da paleta é de outro componente e continua funcionando.
 */
export function useShortcuts(types: readonly NewRecordType[], enabled: boolean): void {
  const typesRef = useRef(types);
  typesRef.current = types;

  useEffect(() => {
    if (!enabled) return undefined;
    let armedAt: number | null = null;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (hasModifier(event) || event.shiftKey || isEditableTarget(event.target) || isInsideOverlay(event.target)) {
        armedAt = null;
        return;
      }
      const key = event.key.toLowerCase();
      const now = Date.now();
      if (armedAt !== null && now - armedAt <= SHORTCUT_WINDOW_MS) {
        armedAt = null;
        const type = newRecordTypeByKey(key);
        const allowed = type && typesRef.current.some((item) => item.id === type.id);
        if (allowed) {
          event.preventDefault();
          type.open();
          return;
        }
        // "N N" ou uma letra sem tipo: se for outro N, recomeça a sequência.
        if (key !== START_KEY) return;
      }
      armedAt = key === START_KEY ? now : null;
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}

/**
 * Atende `openNewRecord(id)` vindo de qualquer lugar. Confere de novo se o tipo está na lista
 * permitida (fase + permissão) antes de navegar para a tela com `?novo=1`.
 */
export function useNewRecordNavigation(types: readonly NewRecordType[]): void {
  const navigate = useNavigate();
  const typesRef = useRef(types);
  typesRef.current = types;

  useEffect(() => {
    const onOpen = (event: Event) => {
      const id = (event as CustomEvent<OpenNewRecordDetail>).detail?.id;
      const type = typesRef.current.find((item) => item.id === id);
      if (!type) {
        toast.error("Esse cadastro não está disponível para você agora", {
          description: "Ele ainda não existe nesta versão ou o seu perfil não permite criar esse registro.",
        });
        return;
      }
      navigate(newRecordHref(type.id));
    };
    document.addEventListener(OPEN_NEW_RECORD_EVENT, onOpen);
    return () => document.removeEventListener(OPEN_NEW_RECORD_EVENT, onOpen);
  }, [navigate]);
}
