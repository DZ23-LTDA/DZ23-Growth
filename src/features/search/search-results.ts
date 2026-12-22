import { CURRENT_PHASE, isAvailable, type Phase } from "@/app/modules/types";
import { fiscalDocumentPath } from "@/features/fiscal/paths";
import { osPath } from "@/features/service-orders/labels";
import type { SearchRecordResult } from "@/services/search.service";

/**
 * F4-I7 — a nota fiscal na busca. O servidor acha a nota por número, chave ou cliente e já esconde as que a pessoa não pode
 * ver; o navegador só decide para onde o resultado leva. A partir da F4 a nota abre o detalhe dela (`/dashboard/fiscal/:id`);
 * antes, o detalhe não existe e vale o endereço que o servidor mandou (a lista com a nota destacada).
 */
export const FISCAL_SEARCH_AVAILABLE_FROM: Phase = "F4";

/**
 * F5-H3 — a ordem de serviço na busca (por número e cliente). O servidor só a procura a partir da F5; achada, ela abre o detalhe
 * (`/dashboard/ordens-de-servico/:id`), que só entra no menu na virada da F5 (J1). Antes disso vale o endereço do servidor.
 */
export const SERVICE_ORDER_SEARCH_AVAILABLE_FROM: Phase = "F5";

export function searchResultHref(result: SearchRecordResult, phase: Phase = CURRENT_PHASE): string {
  if (result.type === "fiscal_document" && isAvailable(FISCAL_SEARCH_AVAILABLE_FROM, phase)) return fiscalDocumentPath(result.id);
  if (result.type === "service_order" && isAvailable(SERVICE_ORDER_SEARCH_AVAILABLE_FROM, phase)) return osPath(result.id);
  return result.href;
}
