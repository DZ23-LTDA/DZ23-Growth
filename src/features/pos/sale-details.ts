/** G-03 — quem compra, quem vendeu (comissão) e as observações da venda do caixa. */
export interface SaleDetails {
  clientId: string | null;
  /** Nome do cliente escolhido (ou o texto que está sendo digitado na busca). */
  clientName: string;
  vendor: string;
  observations: string;
}

export const EMPTY_SALE_DETAILS: SaleDetails = { clientId: null, clientName: "", vendor: "", observations: "" };

/** O que vai no corpo da venda (`POST /api/pos/v2/sales`) e na fila do aparelho: só o que foi preenchido. */
export function saleDetailsBody(details: SaleDetails): { clientId?: string; vendor?: string; observations?: string } {
  const vendor = details.vendor.trim();
  const observations = details.observations.trim();
  return {
    ...(details.clientId ? { clientId: details.clientId } : {}),
    ...(vendor ? { vendor } : {}),
    ...(observations ? { observations } : {}),
  };
}
