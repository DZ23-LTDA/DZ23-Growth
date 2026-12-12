/**
 * Chaves do React Query da DC-e, com a empresa na 2ª posição. As declarações ficam sob `["fiscal", empresa]`: o que a área fiscal
 * atualiza depois de emitir ou cancelar atualiza também esta tela. A prévia fica fora (nunca é refeita por uma emissão que termina).
 */
export const dceKeys = {
  declarations: (companyId: string) => ["fiscal", companyId, "dce", "declarations"] as const,
  preview: (companyId: string, id: string, nonce: number) => ["fiscal-dce-preview", companyId, id, nonce] as const,
};
