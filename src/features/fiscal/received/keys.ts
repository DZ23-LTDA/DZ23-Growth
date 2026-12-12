import type { ManifestKind, ReceivedListParams } from "./api";

/**
 * F4-I4 — chaves do React Query das notas recebidas. Ficam sob o prefixo `fiscal` com a empresa na 2ª posição: trocar de
 * empresa nunca mostra o cache da anterior, e invalidar `["fiscal", empresa]` refaz a lista e os contadores do Início e do sino.
 */
export const receivedKeys = {
  list: (companyId: string, params: ReceivedListParams) => ["fiscal", companyId, "received", "list", params] as const,
  alerts: (companyId: string, limit: number) => ["fiscal", companyId, "received", "alerts", limit] as const,
  captureTargets: (companyId: string) => ["fiscal", companyId, "received", "capture-targets"] as const,
  // A prévia e a sugestão dos diálogos ficam FORA do prefixo `fiscal`: o envio invalida `["fiscal", empresa]` para refazer as
  // listas, e uma prévia que se refizesse sozinha mudaria por baixo do que a pessoa está confirmando. `nonce` muda a cada
  // "ver a prévia de novo"; os dois somem do cache ao fechar o diálogo.
  preview: (companyId: string, id: string, kind: ManifestKind, nonce: number) => ["fiscal-dialog", companyId, "received", id, "preview", kind, nonce] as const,
  suggestion: (companyId: string, id: string) => ["fiscal-dialog", companyId, "received", id, "suggestion"] as const,
  // Igual à prévia da manifestação: fora do prefixo `fiscal` (confirmar invalida a lista, não a prévia que a pessoa está lendo).
  productImport: (companyId: string, id: string, nonce: number) => ["fiscal-dialog", companyId, "received", id, "product-import", nonce] as const,
};
