import { NewRecordMenu } from "@/features/new-record/NewRecordMenu";

/**
 * Botão "Novo" do cabeçalho: o menu próprio de "Novo registro" (F1-G3), com os tipos
 * disponíveis e permitidos, na ordem do ramo, e os atalhos N + letra. O `Topbar` não muda.
 */
export function NewRecordButton() {
  return <NewRecordMenu />;
}
