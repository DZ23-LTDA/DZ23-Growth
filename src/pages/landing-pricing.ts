import type { BillingPlanDto } from "@/services/billing/billing-api-client";
import type { SubscriptionPlan } from "@/types/subscription";

function numericLimit(plan: BillingPlanDto | undefined, key: string): number | null {
  const value = plan?.limits[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function publicPlanHighlights(
  plan: SubscriptionPlan,
  backendPlan: BillingPlanDto | undefined,
): string[] {
  if (!backendPlan) return plan.highlights.slice(0, 5);

  // As chaves de PlanLimitKey (D18). -1 = sem limite (uso justo).
  const users = numericLimit(backendPlan, "users");
  const companies = numericLimit(backendPlan, "companies");
  const whatsapp = numericLimit(backendPlan, "whatsappNumbers");
  const fiscal = numericLimit(backendPlan, "fiscalDocumentsPerMonth");
  const sofiaMessages = numericLimit(backendPlan, "sofiaMessagesPerMonth");
  const n = (value: number) => value.toLocaleString("pt-BR");

  return [
    users !== null ? `${n(users)} ${users === 1 ? "usuário" : "usuários"}` : null,
    companies !== null ? `${n(companies)} ${companies === 1 ? "empresa" : "empresas"}` : null,
    whatsapp !== null ? `${n(whatsapp)} ${whatsapp === 1 ? "número de WhatsApp" : "números de WhatsApp"}` : null,
    fiscal !== null
      ? fiscal < 0 ? "Notas fiscais sem limite (uso justo)" : `${n(fiscal)} notas fiscais/mês`
      : null,
    sofiaMessages !== null && sofiaMessages > 0 ? `${n(sofiaMessages)} mensagens da Sofia/mês` : null,
  ].filter((item): item is string => Boolean(item)).slice(0, 5);
}

/** O nome exibido vem da matriz (DEC-67), pelo catálogo: Controle, Avançado, Performance. */
export function planCtaAccessibleLabel(plan: Pick<SubscriptionPlan, "id" | "name">): string | undefined {
  if (plan.id === "starter") return undefined;
  return `Assinar plano ${plan.name}`;
}

/** Centavos em reais; valor inteiro sai sem centavos (a economia anual fica redonda). */
export function formatBrlCents(cents: number): string {
  const whole = cents % 100 === 0;
  return (cents / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

const CYCLE_MONTHS = { monthly: 1, sixMonth: 6, yearly: 12 } as const;

/** Equivalente mensal do total de um ciclo (DEC-67), em centavos. */
export function monthlyEquivalentCents(cycleTotalCents: number, cycle: keyof typeof CYCLE_MONTHS): number {
  return Math.round(cycleTotalCents / CYCLE_MONTHS[cycle]);
}
