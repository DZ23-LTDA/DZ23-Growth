/**
 * Ciclo de cobrança, compartilhado pelo frontend (via `@matrix`) e pelo backend.
 *
 * O link `/checkout?cycle=annual` cobrava mensal: o frontend só reconhecia
 * `yearly`/`sixMonth` e qualquer outro valor virava `monthly` em silêncio (A02).
 * Aqui os apelidos aceitos são declarados uma vez; o que não for reconhecido
 * devolve `null`, e quem chama decide mostrar "Ciclo inválido" ou responder 400.
 */
export const BILLING_CYCLES = ['monthly', 'sixMonth', 'yearly'] as const;
export type BillingCycle = (typeof BILLING_CYCLES)[number];

const ALIASES: Readonly<Record<string, BillingCycle>> = {
  monthly: 'monthly',
  mensal: 'monthly',
  mes: 'monthly',
  '1m': 'monthly',
  sixmonth: 'sixMonth',
  six_month: 'sixMonth',
  semiannual: 'sixMonth',
  semestral: 'sixMonth',
  '6m': 'sixMonth',
  yearly: 'yearly',
  annual: 'yearly',
  anual: 'yearly',
  ano: 'yearly',
  '12m': 'yearly',
};

export function normalizeBillingCycle(value: string | null | undefined): BillingCycle | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(ALIASES, key) ? ALIASES[key]! : null;
}
