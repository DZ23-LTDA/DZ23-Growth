import type { PaymentMethod } from "./api";

/**
 * F5-D7 — o TROCO é a única conta do caixa no navegador (plano da F5, "Regras globais"; ADR-0008 §2.3). O total vem da prévia
 * do servidor; aqui só se compara o que a pessoa lançou nas formas com esse total. O servidor confere de novo ao gravar:
 * Σ pagamentos − troco = total (`422 POS_PAYMENTS_MISMATCH`) e troco ≤ dinheiro entregue (`422 POS_CHANGE_INVALID`).
 */
export interface PaymentSituation {
  paidCents: number;
  /** Quanto falta para o total (0 quando cobre). */
  missingCents: number;
  /** Troco a devolver (só sai do dinheiro). */
  changeCents: number;
  valid: boolean;
  reason: string | null;
}

export function paymentSituation(totalCents: number, payments: ReadonlyArray<{ method: PaymentMethod; amountCents: number }>): PaymentSituation {
  let paidCents = 0;
  let cashCents = 0;
  for (const payment of payments) {
    paidCents += payment.amountCents;
    if (payment.method === "dinheiro") cashCents += payment.amountCents;
  }
  if (payments.length === 0 || payments.some((payment) => !(payment.amountCents > 0))) {
    return { paidCents, missingCents: Math.max(totalCents - paidCents, 0), changeCents: 0, valid: false, reason: "Informe o valor de cada forma de pagamento." };
  }
  if (paidCents < totalCents) {
    return { paidCents, missingCents: totalCents - paidCents, changeCents: 0, valid: false, reason: null };
  }
  const excess = paidCents - totalCents;
  if (excess > cashCents) {
    return { paidCents, missingCents: 0, changeCents: 0, valid: false, reason: "O troco só sai do dinheiro: ajuste o valor do Pix ou do cartão para o total." };
  }
  return { paidCents, missingCents: 0, changeCents: excess, valid: true, reason: null };
}
