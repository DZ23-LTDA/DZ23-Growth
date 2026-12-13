import { CURRENT_PHASE, isAvailable, type Phase } from "@/app/modules/types";
import { fiscalDocumentPath } from "@/features/fiscal/paths";
import type { SearchRecordResult } from "@/services/search.service";

/**
 * F4-I7 — a nota fiscal na busca. O servidor acha a nota por número, chave ou cliente e já esconde as que a pessoa não pode
 * ver; o navegador só decide para onde o resultado leva. A partir da F4 a nota abre o detalhe dela (`/dashboard/fiscal/:id`);
 * antes, o detalhe não existe e vale o endereço que o servidor mandou (a lista com a nota destacada).
 */
export const FISCAL_SEARCH_AVAILABLE_FROM: Phase = "F4";

export function searchResultHref(result: SearchRecordResult, phase: Phase = CURRENT_PHASE): string {
  if (result.type === "fiscal_document" && isAvailable(FISCAL_SEARCH_AVAILABLE_FROM, phase)) return fiscalDocumentPath(result.id);
  return result.href;
}
