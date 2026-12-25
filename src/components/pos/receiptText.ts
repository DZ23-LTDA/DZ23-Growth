import { formatCents, formatQty, METHOD_LABEL } from "@/features/pos/format";
import type { PosReceipt } from "@/features/pos/api";
import { formatInstant } from "@/lib/instante";

export const SECOND_COPY = "SEGUNDA VIA";
/** A primeira impressão é a primeira via; toda impressão depois dela é segunda via. */
export const isSecondCopy = (copy: number): boolean => copy >= 2;

/** Número curto para falar da venda ("F6F6F6F6"): começo do id, que é o que a lista e o suporte acham. */
export const saleNumber = (saleId: string): string => saleId.replace(/-/gu, "").slice(0, 8).toUpperCase();

/** O comprovante em texto, para copiar, baixar ou mandar por mensagem. Os mesmos dados do papel, com a hora da empresa. */
export function buildReceiptText(receipt: PosReceipt & { pendingSend?: boolean }, copy: number): string {
  const { company } = receipt;
  const at = (value: string | null) => formatInstant(value, receipt.timeZone, "data-hora");
  return [
    company.name, company.unit, company.document ? `CNPJ ${company.document}` : null, company.address, company.phone,
    "*** NÃO É DOCUMENTO FISCAL ***",
    isSecondCopy(copy) ? `*** ${SECOND_COPY} ***` : null,
    receipt.canceled ? "*** VENDA CANCELADA ***" : null,
    receipt.pendingSend ? "*** Venda ainda não enviada ***" : null,
    `Venda ${saleNumber(receipt.saleId)} em ${at(receipt.soldAt)}`,
    receipt.terminal ? `Caixa: ${receipt.terminal}` : null,
    receipt.operator ? `Operador: ${receipt.operator}` : null,
    receipt.vendor ? `Vendedor: ${receipt.vendor}` : null,
    receipt.client ? `Cliente: ${receipt.client.name}${receipt.client.document ? ` (${receipt.client.document})` : ""}` : null,
    "----------------------------",
    ...receipt.items.map((item) => `${formatQty(item.qtyMilli)} × ${formatCents(item.unitPriceCents)} ${item.name}: ${formatCents(item.totalCents)}${item.discountCents > 0 ? ` (desconto de ${formatCents(item.discountCents)})` : ""}`),
    "----------------------------",
    `Subtotal: ${formatCents(receipt.subtotalCents)}`,
    receipt.discountCents > 0 ? `Desconto: -${formatCents(receipt.discountCents)}` : null,
    `TOTAL: ${formatCents(receipt.totalCents)}`,
    ...receipt.payments.map((payment) => `${METHOD_LABEL[payment.method]}: ${formatCents(payment.amountCents)}`),
    receipt.changeCents > 0 ? `Troco: ${formatCents(receipt.changeCents)}` : null,
    receipt.observations ? `Obs.: ${receipt.observations}` : null,
    receipt.canceled ? `Cancelada em ${at(receipt.canceled.at)}${receipt.canceled.reason ? `: ${receipt.canceled.reason}` : ""}` : null,
    "Comprovante de venda. Não substitui a nota fiscal.",
  ].filter((line): line is string => Boolean(line)).join("\n");
}
