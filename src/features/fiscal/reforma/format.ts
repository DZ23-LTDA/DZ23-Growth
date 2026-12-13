import { hojeLocal } from "@/lib/date-br";

/**
 * F4-I6: formatos da aba Reforma. Só apresentação: alíquota em partes por milhão (ppm) vira "0,9%" por divisão inteira de
 * texto, sem multiplicar valor nenhum; CNPJ ganha máscara; datas `AAAA-MM-DD` não passam por fuso (o "hoje" é o de Brasília).
 */

/** 9000 ppm → "0,9%"; 180000 → "18%"; 0 → "0%". 1 ppm = 0,0001%. */
export function ppmToPercent(ppm: number): string {
  const whole = Math.trunc(ppm / 10_000);
  const fraction = String(Math.abs(ppm) % 10_000).padStart(4, "0").replace(/0+$/u, "");
  return `${whole}${fraction ? `,${fraction}` : ""}%`;
}

/** "11222333000181" → "11.222.333/0001-81"; texto fora de 14 dígitos volta como veio. */
export function cnpjText(value: string): string {
  const digits = value.replace(/\D/gu, "");
  if (digits.length !== 14) return value;
  return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
}

/** Primeiro dia do mês de hoje em Brasília, `AAAA-MM-01` (o período padrão do quadro de notas). */
export function monthStartIso(now: Date = new Date()): string {
  return `${hojeLocal(now).slice(0, 7)}-01`;
}