import type { CanAccess } from "@/app/modules/shortcuts";
import { useAccess } from "@/features/access/useAccess";

/**
 * Quem pode criar o quê no menu "Novo", nos atalhos e na seção "Criar" da paleta.
 *
 * O servidor decide; o navegador só esconde o que ele já nega. A fonte é o acesso efetivo que
 * chega no /me (F1-C5): `can(recurso, "create")`.
 */
export function useNewRecordCan(): CanAccess {
  return useAccess().can;
}
