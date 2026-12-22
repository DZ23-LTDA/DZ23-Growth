/**
 * F6-F1 — textos dos relatórios. O servidor manda tudo pronto (centavos inteiros, pontos-base inteiros, milésimos inteiros,
 * datas de negócio AAAA-MM-DD); aqui só se escreve o número como a pessoa lê. Nenhuma conta: os números inteiros viram texto
 * por corte de dígitos, sem dividir, multiplicar nem arredondar (a regra vive em `sem-calculo-relatorios.test.ts`).
 */
import type { ColumnKind } from "./api";

const INTEGER = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });

const NO_VALUE = "—";

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/gu, ".");
}

/** Inteiro seguro → dígitos (sem sinal) com pelo menos `min` casas, para cortar a parte inteira e a decimal. */
function digitsOf(value: number, min: number): string {
  return String(Math.abs(value)).padStart(min, "0");
}

export function formatInteger(value: number): string {
  return INTEGER.format(value);
}

/** Centavos inteiros → "R$ 620,00" ("-R$ 1,00" quando negativo, como o resto do app). */
export function formatCents(cents: number): string {
  const digits = digitsOf(cents, 3);
  return `${cents < 0 ? "-" : ""}R$ ${groupThousands(digits.slice(0, -2))},${digits.slice(-2)}`;
}

/** Pontos-base inteiros → "20,00 %"; com `signed`, "+55,00 %". `null` = "sem base" (a base do cálculo era zero). */
export function formatBp(bp: number | null | undefined, options: { signed?: boolean } = {}): string {
  if (bp === null || bp === undefined) return "sem base";
  const digits = digitsOf(bp, 3);
  const sign = bp < 0 ? "-" : options.signed === true && bp > 0 ? "+" : "";
  return `${sign}${groupThousands(digits.slice(0, -2))},${digits.slice(-2)} %`;
}

/** Milésimos inteiros → quantidade sem zeros sobrando ("1,5", "2", "12,345"). */
export function formatMilli(milli: number): string {
  const digits = digitsOf(milli, 4);
  const whole = groupThousands(digits.slice(0, -3));
  const fraction = digits.slice(-3).replace(/0+$/u, "");
  return `${milli < 0 ? "-" : ""}${whole}${fraction === "" ? "" : `,${fraction}`}`;
}

export function formatDays(days: number): string {
  return `${formatInteger(days)} ${days === 1 ? "dia" : "dias"}`;
}

/** "2026-12-21" → "21/12/2026", sem passar pelo `Date` (o fuso do aparelho nunca muda o dia). */
export function formatDateBR(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : date;
}

/** Instante ISO → "22/12/2026 10:30" no fuso da empresa; inválido → traço. */
export function formatInstant(iso: string, timeZone: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return NO_VALUE;
  const parts = new Intl.DateTimeFormat("pt-BR", {
    timeZone, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(time));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("day")}/${part("month")}/${part("year")} ${part("hour")}:${part("minute")}`;
}

/** Célula de tabela pelo tipo da coluna. Nulo/ausente vira traço (nunca zero); valor de tipo inesperado aparece como veio. */
export function formatCell(value: unknown, kind: ColumnKind): string {
  if (value === null || value === undefined) return NO_VALUE;
  if (kind === "texto") return String(value);
  if (kind === "data") return typeof value === "string" ? formatDateBR(value) : String(value);
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return String(value);
  switch (kind) {
    case "centavos": return formatCents(value);
    case "pontos_base": return formatBp(value);
    case "milesimos": return formatMilli(value);
    case "dias": return formatDays(value);
    case "inteiro": return formatInteger(value);
    default: return String(value);
  }
}
