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
    users !== null ? `${n(users)} usuários` : null,
    companies !== null ? `${n(companies)} ${companies === 1 ? "empresa" : "empresas"}` : null,
    whatsapp !== null ? `${n(whatsapp)} ${whatsapp === 1 ? "número de WhatsApp" : "números de WhatsApp"}` : null,
    fiscal !== null
      ? fiscal < 0 ? "Notas fiscais sem limite (uso justo)" : `${n(fiscal)} notas fiscais/mês`
      : null,
    sofiaMessages !== null && sofiaMessages > 0 ? `${n(sofiaMessages)} mensagens da Sofia/mês` : null,
  ].filter((item): item is string => Boolean(item)).slice(0, 5);
}

const publicPlanNames: Partial<Record<SubscriptionPlan["id"], string>> = {
  professional: "Profissional",
  business: "Business",
  enterprise: "Enterprise",
};

export function planCtaAccessibleLabel(plan: Pick<SubscriptionPlan, "id" | "name">): string | undefined {
  if (plan.id === "starter") return undefined;
  return `Assinar plano ${publicPlanNames[plan.id] ?? plan.name}`;
}
