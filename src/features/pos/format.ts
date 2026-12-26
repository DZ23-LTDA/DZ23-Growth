/**
 * F5-D7 — escrita e leitura de campos do Caixa. Só mostra o que o servidor devolveu e lê o que a pessoa digitou (vírgula
 * decimal). Nenhum total é calculado aqui.
 */
import { formatInstant, type InstantZone } from "@/lib/instante";
import { centsToInput, formatCents, formatDateBR, formatQty, parseMoneyToCents } from "@/features/purchases/format";

import type { PaymentMethod, ShiftStatus } from "./api";

export { centsToInput, formatCents, formatDateBR, formatQty, parseMoneyToCents };

export const METHOD_LABEL: Record<PaymentMethod, string> = {
  dinheiro: "Dinheiro",
  pix: "Pix",
  debito: "Débito",
  credito: "Crédito",
  vale: "Vale",
  voucher: "Voucher",
  fiado: "Fiado",
  crediario: "Crediário",
  link: "Link de pagamento",
};

export const SHIFT_STATUS_LABEL: Record<ShiftStatus, string> = {
  aberto: "Aberto",
  fechando: "Em fechamento",
  fechado: "Fechado",
  divergente: "Fechado com divergência",
};

/** ISO → "DD/MM/AAAA HH:MM" no fuso da empresa. */
export const formatDateTimeBR = (value: string | null | undefined, zone: InstantZone): string => formatInstant(value, zone, "data-hora", value || "—");

/** Diferença com sinal, como o servidor devolveu ("−R$ 0,50", "+R$ 1,00", "R$ 0,00"). */
export function formatSignedCents(cents: number): string {
  if (cents === 0) return formatCents(0);
  return cents < 0 ? `-${formatCents(-cents)}` : `+${formatCents(cents)}`;
}

/** "1 venda" / "3 vendas". */
export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
