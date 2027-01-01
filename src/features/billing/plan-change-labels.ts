import { formatBRL, fromCents } from "@/lib/money";
import { PLAN_BY_ID } from "@/features/billing/catalog";
import type { PlanChoiceDto } from "@/services/billing/billing-api-client";
import type { BillingCycle } from "@/types/subscription";

export const CYCLE_LABELS: Record<BillingCycle, string> = { monthly: "mensal", sixMonth: "semestral", yearly: "anual" };
export const CYCLE_PERIOD: Record<BillingCycle, string> = { monthly: "por mês", sixMonth: "a cada 6 meses", yearly: "por ano" };

export const centsLabel = (cents: number) => formatBRL(fromCents(cents));
/** "Avançado, cobrança anual" */
export const planChoiceLabel = ({ planCode, interval }: PlanChoiceDto) => `${PLAN_BY_ID[planCode].name}, cobrança ${CYCLE_LABELS[interval]}`;
