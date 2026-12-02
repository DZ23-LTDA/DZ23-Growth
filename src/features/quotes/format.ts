/**
 * F2-G9 — textos do orçamento para o cliente (página pública e PDF). Dinheiro sai das funções de
 * `backend/shared/src/money.ts` (regra da F2: nada de float), com espaço comum depois do "R$" — o
 * NBSP do `Intl` não existe em todas as fontes do PDF.
 */
import { formatBRL } from "../../../backend/shared/src/money";

export function formatMoney(cents: number): string {
  return formatBRL(cents);
}

/** "2026-12-31" → "31/12/2026"; data-hora → dia em Brasília. */
export function formatDate(value: string | undefined): string {
  if (!value) return "—";
  const pure = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (pure) return `${pure[3]}/${pure[2]}/${pure[1]}`;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return "—";
  return new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(time));
}

/** Quantidade da API ("1.5000", "3") → "1,5", "3". */
export function formatQuantity(quantity: string): string {
  const match = /^(-?\d+)(?:\.(\d+))?$/u.exec(quantity.trim());
  if (!match) return quantity;
  const decimals = (match[2] ?? "").replace(/0+$/u, "");
  const integer = match[1]!.replace(/\B(?=(\d{3})+(?!\d))/gu, ".");
  return decimals ? `${integer},${decimals}` : integer;
}

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  pix: "Pix",
  boleto: "Boleto",
  cartao_credito: "Cartão de crédito",
  cartao_debito: "Cartão de débito",
  dinheiro: "Dinheiro",
  transferencia: "Transferência",
  a_combinar: "A combinar",
  outro: "Outro",
};

export function paymentMethodLabel(method: string): string {
  return PAYMENT_METHOD_LABELS[method] ?? "Outro";
}

export function installmentLabel(number: number, total: number): string {
  return total <= 1 ? "Parcela única" : `${number}ª parcela`;
}

/** "CNPJ 11.222.333/0001-81" (14 dígitos) ou "CPF ..." (11), ou o texto como veio. */
export function documentLabel(document: string | undefined): string | undefined {
  if (!document) return undefined;
  const digits = document.replace(/\D/gu, "");
  if (digits.length === 11) return `CPF ${document}`;
  return `CNPJ ${document}`;
}

export function placeLabel(city: string | undefined, state: string | undefined): string | undefined {
  if (city && state) return `${city}/${state}`;
  return city || state || undefined;
}
