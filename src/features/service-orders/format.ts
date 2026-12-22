/**
 * F5-E5 — formatos e leitura de campos das ordens de serviço. Dinheiro vem do servidor em centavos inteiros e só vira
 * "R$ 1.234,56" na hora de mostrar; quantidade vem em milésimos. O que a pessoa digita vira centavos e milésimos aqui, por
 * texto (sem ponto flutuante); a tela nunca soma, multiplica nem divide valor.
 */
import { formatBRL } from "../../../backend/shared/src/money";
import { formatQuantityBR, parseQuantity } from "../../../backend/shared/src/quantity";

export { dateBr } from "@/features/sales/sales-form.schema";

export const brl = (cents: number): string => formatBRL(cents);

/** Milésimos → "2" ou "2,5" ou "0,125" (até 3 casas, sem zeros à direita). */
export function qtyText(qtyMilli: number): string {
  return formatQuantityBR(qtyMilli).replace(/,?0+$/u, "");
}

/** Texto da tela ("2,5") → milésimos; `null` quando não é uma quantidade válida maior que zero. */
export function readQuantity(text: string): number | null {
  try {
    const value = parseQuantity(text);
    return value > 0 ? value : null;
  } catch {
    return null;
  }
}

/** "150,00", "150" ou "1.250,5" → centavos; `null` quando o texto não é um valor em reais. */
export function readMoneyCents(text: string): number | null {
  const match = /^\s*(?:R\$\s*)?(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?\s*$/u.exec(text);
  if (!match) return null;
  const reais = Number(match[1]!.replace(/\./gu, ""));
  const cents = Number((match[2] ?? "").padEnd(2, "0"));
  const total = reais * 100 + cents;
  return Number.isSafeInteger(total) ? total : null;
}

/** Centavos → texto de campo ("150,00"), para devolver ao formulário o valor que o servidor guardou. */
export function centsToField(cents: number): string {
  return formatBRL(cents).replace("R$ ", "");
}

const DATE_TIME = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/** Instante ISO → "15/12/2026 12:00" no horário de Brasília. */
export function dateTimeBr(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return DATE_TIME.format(date).replace(",", "");
}

/** Tamanho de arquivo para a pessoa: "2 KiB", "9,5 MiB". */
export function sizeText(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",").replace(/,0$/u, "")} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

/** `datetime-local` ("2026-12-15T09:00") → instante ISO com fuso (o do aparelho). `null` se vazio ou inválido. */
export function localToIso(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
