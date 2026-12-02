import { formatBRL, fromCents } from "@/lib/money";

/** F2-G10 — formatos do funil (fora dos componentes por causa do recarregamento rápido do Vite). */
export function formatMoneyCents(cents: number): string {
  return formatBRL(fromCents(cents));
}

/** "2026-12-20" → "20/12/2026". */
export function formatDateBR(iso: string | undefined): string {
  if (!iso) return "";
  const [year, month, day] = iso.slice(0, 10).split("-");
  return `${day}/${month}/${year}`;
}

/** "Nenhuma oportunidade", "1 oportunidade", "3 oportunidades". */
export function countText(count: number): string {
  if (count === 0) return "Nenhuma oportunidade";
  return count === 1 ? "1 oportunidade" : `${count} oportunidades`;
}
