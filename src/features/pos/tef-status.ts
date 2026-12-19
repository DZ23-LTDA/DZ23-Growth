import type { CardTransaction } from "./api";

/**
 * F5-D7 (D4): estado da cobrança na maquininha, com os textos do plano. Nunca mostra número do cartão: só bandeira e os 4
 * últimos dígitos que a maquininha devolveu. "Incerta" bloqueia nova cobrança até a consulta (o servidor também recusa:
 * `409 POS_TEF_CART_HAS_OPEN_TRANSACTION`).
 */
export function tefStatusText(transaction: CardTransaction): string {
  switch (transaction.status) {
    case "pendente":
      return "Aguardando cartão…";
    case "aprovada":
      return `Aprovada — NSU ${transaction.nsu?.trim() || "não informado"}`;
    case "negada":
      return `Negada — ${transaction.declineReason?.trim() || "a maquininha não informou o motivo"}`;
    case "incerta":
      return "Situação incerta — consultando, não cobre de novo";
    case "cancelada":
      return "Cobrança desfeita";
  }
}

/** A cobrança ainda pode virar cobrança de verdade: bloqueia nova tentativa no mesmo carrinho. */
export function isOpenCharge(transaction: CardTransaction | null | undefined): boolean {
  return transaction?.status === "pendente" || transaction?.status === "incerta";
}
