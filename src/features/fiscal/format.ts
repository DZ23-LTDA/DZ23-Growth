/**
 * F4-I1: formatos da área fiscal. Dinheiro vem do servidor em centavos inteiros (`*Cents`) e só vira "R$ 1.234,56" na
 * hora de mostrar. Datas `AAAA-MM-DD` viram "10/12/2026" sem passar por `Date` local (sem fuso). A tela nunca soma nem
 * calcula valor fiscal.
 */
import { formatBRL, toCents } from "../../../backend/shared/src/money";

export { dateBr } from "@/features/sales/sales-form.schema";

export const brl = (cents: number): string => formatBRL(cents);

const INTEGER = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });

export const countText = (value: number): string => INTEGER.format(value);

/** Motivo curto para a linha: a lista mostra o começo da mensagem do emissor; o texto inteiro fica no detalhe da nota. */
export const SHORT_REASON_LENGTH = 140;

export function shortReason(message: string): string {
  const text = message.trim().replace(/\s+/gu, " ");
  return text.length > SHORT_REASON_LENGTH ? `${text.slice(0, SHORT_REASON_LENGTH - 1).trimEnd()}…` : text;
}

/** Reais com vírgula ou ponto e até 2 casas ("50", "50,00", "1.234,56"). */
const MONEY = /^\d{1,3}(\.\d{3})*(,\d{1,2})?$|^\d+([.,]\d{1,2})?$/u;

/** O valor digitado, em centavos; `null` quando vazio ou fora do formato. */
export function centsFromText(text: string): number | null {
  const value = text.trim();
  if (value === "" || !MONEY.test(value)) return null;
  try {
    return toCents(value);
  } catch {
    return null;
  }
}
