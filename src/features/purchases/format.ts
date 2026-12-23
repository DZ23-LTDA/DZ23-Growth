/**
 * F5-F1 — formatação e leitura de campos da tela de Compras.
 *
 * Só mostra o que o servidor devolveu. Dinheiro chega em centavos inteiros (`*Cents`) e quantidade em milésimos
 * inteiros (`*QtyMilli`); aqui só se escreve o número para a pessoa e se lê o que ela digitou. Nenhum total, custo, imposto
 * ou saldo é calculado no navegador.
 */
import { formatDayOrInstant, type InstantZone } from "@/lib/instante";
import { formatBRL } from "@/lib/money";

import { formatQuantityBR } from "../../../backend/shared/src/quantity";

/** Centavos inteiros → "R$ 1.234,50" (só escrita; a conta é do servidor). */
export function formatCents(cents: number): string {
  return formatBRL(cents / 100);
}

/** Valor que pode faltar para quem não vê custo: no lugar, um traço (nunca zero inventado). */
export function formatCentsOrDash(cents: number | null | undefined): string {
  return typeof cents === "number" ? formatCents(cents) : "—";
}

/** Valor da nota na lista: o que o fornecedor cobra (nota de 2027 em diante, com CBS e IBS) ou o total da nota. FIX-CUSTO-2027. */
export function noteAmountText(note: { totalCents: number | null; amountDue?: { cents: number } }, missing: string): string {
  const cents = note.amountDue?.cents ?? note.totalCents;
  return cents === null ? missing : formatCents(cents);
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u;
const LOCAL_DAY = /^(\d{4})-(\d{2})-(\d{2})T[\d:.]+[+-]\d{2}:\d{2}$/u;
const DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})/u;

/**
 * `AAAA-MM-DD` → `DD/MM/AAAA` (data pura não muda de dia). Data e hora ISO (`createdAt`) → o dia no fuso da empresa: um registro de
 * 30/12 às 22:30 (`2026-12-31T01:30Z`) aparece em 30/12, não em 31/12 (G-10).
 */
export function formatDateBR(value: string | null | undefined, zone: InstantZone): string {
  if (!value) return "—";
  if (DATE_ONLY.test(value) || !Number.isNaN(Date.parse(value))) return formatDayOrInstant(value, zone);
  const prefix = DATE_PREFIX.exec(value);
  return prefix ? `${prefix[3]}/${prefix[2]}/${prefix[1]}` : value;
}

/** Milésimos → "1,5" (até 3 casas, vírgula decimal). */
export function formatQty(qtyMilli: number): string {
  const text = formatQuantityBR(qtyMilli);
  return text.includes(",") ? text.replace(/0+$/u, "").replace(/,$/u, "") : text;
}

/** Fator de conversão ×10⁴ → "12" ("CX com 12" = 120000) ou "0,5". */
export function formatFactor(factor4: number): string {
  return new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 4 }).format(factor4 / 10_000);
}

/** "CX = 12 UN": a unidade de compra, o fator e a unidade do estoque. */
export function describeConversion(purchaseUnit: string, factor4: number, stockUnit: string): string {
  return `${purchaseUnit} = ${formatFactor(factor4)} ${stockUnit}`;
}

const FACTOR_PATTERN = /^(\d{1,9})(?:,(\d{1,4}))?$/u;
const MONEY_PATTERN = /^(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/u;

/** "12" → 120000; "0,5" → 5000. Só vírgula decimal, até 4 casas; `null` quando não dá para ler (ou é zero). */
export function parseFactor4(text: string): number | null {
  const match = FACTOR_PATTERN.exec(text.trim());
  if (!match) return null;
  const value = Number(match[1]) * 10_000 + Number((match[2] ?? "").padEnd(4, "0"));
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** "1.234,50" → 123450; "12,5" → 1250. Só texto da pessoa → centavos inteiros; `null` quando não dá para ler. */
export function parseMoneyToCents(text: string): number | null {
  const trimmed = text.trim();
  const match = MONEY_PATTERN.exec(trimmed);
  if (!match) return null;
  const [whole = "0"] = trimmed.replace(/\./gu, "").split(",");
  const cents = Number(whole) * 100 + Number((match[1] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

const PERCENT_PATTERN = /^(\d{1,3})(?:,(\d{1,4}))?$/u;
const PPM_TOTAL = 1_000_000;

/**
 * Percentual de uma parcela da condição de pagamento ("33,3334") → partes por milhão (333334), como o servidor guarda.
 * Só lê o que a pessoa digitou (até 4 casas, vírgula decimal, de 0,0001 a 100); a soma de 100% quem confere é o servidor.
 */
export function parsePercentPpm(text: string): number | null {
  const match = PERCENT_PATTERN.exec(text.trim());
  if (!match) return null;
  const ppm = Number(match[1]) * 10_000 + Number((match[2] ?? "").padEnd(4, "0"));
  return ppm > 0 && ppm <= PPM_TOTAL ? ppm : null;
}

/** ppm → texto do campo ("500000" → "50"; "333334" → "33,3334"). */
export function ppmToPercentInput(ppm: number): string {
  return new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 4, useGrouping: false }).format(ppm / 10_000);
}

/** Texto de dinheiro para o campo ("1250" centavos → "12,50"). */
export function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2).replace(".", ",");
}

/** Milésimos → texto para o campo ("1500" → "1,5"). */
export function qtyToInput(qtyMilli: number): string {
  return formatQty(qtyMilli);
}

/** Custo médio em texto de máquina ("11.0000") → "R$ 11,0000" (4 casas, só quando a pessoa abre o detalhe). */
export function formatAverageCost(text: string | null | undefined): string {
  if (!text) return "—";
  return `R$ ${text.replace(".", ",")}`;
}

/**
 * FIX-F6-FINAL (R-F6-45, ponto 4): dia da emissão da nota nos avisos das Compras. O servidor manda a emissão com a hora do ESTABELECIMENTO
 * dela escrita (`2026-12-09T23:30:00.000-05:00`): vale o dia que está no texto. Sem isso, o dia no fuso da empresa.
 */
export function formatIssuedDay(issuedAt: string, companyZone: InstantZone): string {
  const local = LOCAL_DAY.exec(issuedAt);
  return local ? `${local[3]}/${local[2]}/${local[1]}` : formatDateBR(issuedAt, companyZone);
}
