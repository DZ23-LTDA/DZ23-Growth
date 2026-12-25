/**
 * F5-F3 — formato dos indicadores do estoque. Só FORMATA o que o servidor devolveu: percentual em ppm inteiro
 * (1.000.000 = 100%), giro e cobertura em texto de máquina ("2.50"), fator de 4 casas da ficha técnica (×10⁴).
 * Nenhuma conta de estoque ou custo é feita aqui.
 */
import { divideRoundHalfEven } from "../../../backend/shared/src/rounding";

/** 750.000 ppm → "75,0%" (uma casa; o meio exato vai para o par, NBR 5891; conta inteira, sem ponto flutuante). */
export function formatPpm(ppm: number): string {
  const tenths = Number(divideRoundHalfEven(BigInt(ppm), 1_000n));
  return `${Math.trunc(tenths / 10)},${Math.abs(tenths % 10)}%`;
}

/** "2.50" → "2,50" (o texto que o servidor calculou, só com a vírgula brasileira). */
export function formatRatio(text: string | null | undefined): string {
  return text ? text.replace(".", ",") : "—";
}

/** Fator da ficha técnica ×10⁴ (2.500) → "0,25" (sem zeros à direita), como a pessoa digitaria. */
export function factorText(factor4: number): string {
  const abs = Math.abs(Math.trunc(factor4));
  const fraction = String(abs % 10_000).padStart(4, "0").replace(/0+$/u, "");
  return `${Math.trunc(abs / 10_000)}${fraction ? `,${fraction}` : ""}`;
}

/**
 * Quantidade da ficha digitada ("0,25", "2") → texto de máquina que o servidor aceita ("0.25", até 4 casas).
 * Devolve a mensagem do problema quando o texto não serve.
 */
export function machineFactor(text: string): { value: string } | { error: string } {
  const raw = text.trim();
  if (!raw) return { error: "Informe a quantidade (ex.: 0,25)." };
  const match = /^(\d{1,10})(?:,(\d+))?$/u.exec(raw);
  if (!match) return { error: "Quantidade: use número com vírgula (ex.: 0,25)." };
  const fraction = match[2] ?? "";
  if (fraction.length > 4) return { error: "Quantidade: use até 4 casas depois da vírgula (ex.: 0,2500)." };
  if (/^0+$/u.test(match[1]!) && /^0*$/u.test(fraction)) return { error: "A quantidade precisa ser maior que zero." };
  return { value: fraction ? `${match[1]}.${fraction}` : match[1]! };
}
