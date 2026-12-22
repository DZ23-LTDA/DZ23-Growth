import type { DivergenceKind, MatchReason, OrderEvent, OrderStatus, PurchaseReturn, QuotationStatus, ReceiptStatus } from "./api";

export const ORDER_STATUS_LABEL: Record<OrderStatus, string> = {
  rascunho: "Rascunho",
  aguardando_aprovacao: "Aguardando aprovação",
  aprovado: "Aprovado",
  parcialmente_recebido: "Parcialmente recebido",
  recebido: "Recebido",
  cancelado: "Cancelado",
};

export const RECEIPT_STATUS_LABEL: Record<ReceiptStatus, string> = {
  rascunho: "Rascunho",
  em_conferencia: "Em conferência",
  confirmado: "Confirmado",
  cancelado: "Cancelado",
};

export const QUOTATION_STATUS_LABEL: Record<QuotationStatus, string> = {
  aberta: "Aberta",
  concluida: "Concluída",
  cancelada: "Cancelada",
};

export const DIVERGENCE_LABEL: Record<DivergenceKind, string> = {
  quantidade_a_mais: "Quantidade a mais que o pedido",
  quantidade_a_menos: "Quantidade a menos que o pedido",
  preco_diferente: "Preço diferente do pedido",
  item_nao_pedido: "Item que não estava no pedido",
};

/** O motivo da sugestão de produto na entrada por XML. */
export const MATCH_REASON_LABEL: Record<MatchReason, string> = {
  vinculo_salvo: "Vínculo salvo antes",
  gtin: "Código de barras (GTIN)",
  codigo_fornecedor: "Código do fornecedor",
  pedido: "Item do pedido",
  nenhum: "Sem sugestão: escolha o produto",
};

export const FINANCE_OUTCOME_LABEL: Record<NonNullable<PurchaseReturn["financeOutcome"]>, string> = {
  abatimento: "Abatido na conta a pagar",
  credito_fornecedor: "Virou crédito com o fornecedor",
  misto: "Abatido na conta a pagar e o resto virou crédito com o fornecedor",
  sem_valor: "Sem valor (custo desconhecido)",
  sem_financeiro: "Sem efeito financeiro lançado",
};

export const EVENT_LABEL: Record<OrderEvent["kind"], string> = {
  criado: "Pedido criado",
  alterado: "Pedido alterado",
  enviado: "Enviado para aprovação",
  aprovado: "Pedido aprovado",
  recusado: "Aprovação recusada",
  cancelado: "Pedido cancelado",
  recebimento: "Mercadoria recebida",
  devolucao: "Mercadoria devolvida",
};

/** Mensagem de "quantidade/preço esperado × recebido" de uma divergência (o servidor manda texto de máquina). */
export function divergenceKindIsMoney(kind: DivergenceKind): boolean {
  return kind === "preco_diferente";
}
