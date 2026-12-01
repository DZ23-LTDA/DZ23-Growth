import type { NewRecordId } from "@/app/modules/shortcuts";

/**
 * Pedir "Novo <registro>" de qualquer lugar (menu "Novo", atalho N + letra, missões) sem estado
 * global nem acesso ao router.
 *
 * Quem atende é o `useNewRecordNavigation`, montado uma vez no shell pelo `NewRecordMenu`: ele
 * confere de novo fase e permissão e navega para a tela com `?novo=1`. Assim existe um só
 * lugar que decide se o formulário pode abrir.
 */
export const OPEN_NEW_RECORD_EVENT = "dz23:new-record-open";

export interface OpenNewRecordDetail {
  id: NewRecordId;
}

export function openNewRecord(id: NewRecordId): void {
  document.dispatchEvent(new CustomEvent<OpenNewRecordDetail>(OPEN_NEW_RECORD_EVENT, { detail: { id } }));
}
