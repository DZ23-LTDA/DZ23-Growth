import type { Sale, PaymentMethod } from "@/services/pos.service";

export const METHOD_LABEL: Record<PaymentMethod, string> = {
  dinheiro: "Dinheiro",
  pix: "PIX",
  debito: "Cartão Débito",
  credito: "Cartão Crédito",
  vale: "Vale",
  voucher: "Voucher",
  fiado: "Fiado",
  crediario: "Crediário",
  link: "Link de pagamento",
};

export function buildReceiptText(sale: Sale, customer: string, company = "DZ23") {
  const linhas = [
    `===== ${company} =====`,
    "*** CUPOM NÃO FISCAL ***",
    `Comprovante de venda #${sale.id}`,
    new Date(sale.createdAt).toLocaleString("pt-BR"),
    `Cliente: ${customer}`,
    sale.vendor ? `Vendedor: ${sale.vendor}` : "",
    "----------------------------",
    ...sale.items.map(
      (i) =>
        `${i.quantity}x ${i.name}  R$ ${(i.unitPrice * i.quantity).toFixed(2)}`,
    ),
    "----------------------------",
    `Subtotal:  R$ ${sale.subtotal.toFixed(2)}`,
    sale.discount > 0 ? `Desconto:  - R$ ${sale.discount.toFixed(2)}` : "",
    `TOTAL:     R$ ${sale.total.toFixed(2)}`,
    "Pagamentos:",
    ...sale.payments.map((p) => `  ${METHOD_LABEL[p.method]}: R$ ${p.amount.toFixed(2)}`),
    sale.status === "cancelada" ? `*** CANCELADA: ${sale.cancelReason ?? ""} ***` : "",
    sale.observations ? `Obs: ${sale.observations}` : "",
    "Este comprovante não é documento fiscal.",
    "============================",
  ].filter(Boolean);
  return linhas.join("\n");
}
