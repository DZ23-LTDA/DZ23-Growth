/**
 * F4-I2 — chaves do TanStack Query do detalhe da nota. Ficam sob o prefixo `fiscal` com a empresa na 2ª posição (como as da
 * lista): trocar de empresa nunca mostra o cache da anterior e invalidar `["fiscal"]` refaz a lista junto.
 */
export const detailKeys = {
  document: (companyId: string, id: string) => ["fiscal", companyId, "detail", id] as const,
  files: (companyId: string, id: string) => ["fiscal", companyId, "detail", id, "files"] as const,
  deliveries: (companyId: string, id: string) => ["fiscal", companyId, "detail", id, "deliveries"] as const,
  /** Prazo do cancelamento mostrado na página (a prévia do diálogo tem chave própria, sempre nova). */
  cancellation: (companyId: string, id: string) => ["fiscal", companyId, "detail", id, "cancellation"] as const,
  cancellationDialog: (companyId: string, id: string, nonce: number) => ["fiscal", companyId, "detail", id, "cancellation-dialog", nonce] as const,
  /** Impostos da nota (snapshot do cálculo). */
  calculation: (companyId: string, id: string) => ["fiscal", companyId, "detail", id, "calculation"] as const,
  /** Capacidades dos modelos pelo emissor que atende o estabelecimento (`GET /api/fiscal/v2/models?establishmentId=`). */
  modelActions: (companyId: string, establishmentId: string) => ["fiscal", companyId, "models", establishmentId] as const,
  /** F4-I4: vínculo da nota com a liquidação no financeiro (bloco "Recebimento"). */
  settlement: (companyId: string, id: string) => ["fiscal", companyId, "detail", id, "settlement"] as const,
  correctionPreview: (companyId: string, id: string, fingerprint: string) => ["fiscal", companyId, "detail", id, "correction-preview", fingerprint] as const,
};
