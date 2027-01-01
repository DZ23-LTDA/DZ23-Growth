import { PLAN_CODES } from '../../../../shared/src/plan-matrix.js';

import type { PlanLimitKey } from '../../../../shared/src/plan-matrix.js';
import type { BillingInterval, BillingPlan, BillingPlanCode } from '../billing.types.js';

export type PlanChangeTiming = 'now' | 'next_period';
export type PlanChoice = { planCode: BillingPlanCode; interval: BillingInterval };

/** R-SEG-21: o que a dona pode querer mudar na troca de plano fica todo aqui. */
export const PLAN_CHANGE_RULES: Readonly<{
  /** Plano ou ciclo maior: vale na hora e cobra só a diferença. */
  raise: PlanChangeTiming;
  /** Plano ou ciclo menor: vale no próximo período, sem devolução. */
  lower: PlanChangeTiming;
  /** Por quantos minutos vale o valor mostrado antes de confirmar. */
  quoteMinutes: number;
  /** Com uma descida marcada para dentro destas horas, subir pede para desistir dela antes: a diferença em aberto dura até 23 horas. */
  scheduledSoonHours: number;
  /** Limites conferidos contra o uso atual; passar do limite só avisa, nada é apagado. */
  warnedLimits: readonly Extract<PlanLimitKey, 'users' | 'companies'>[];
}> = { raise: 'now', lower: 'next_period', quoteMinutes: 30, scheduledSoonHours: 24, warnedLimits: ['users', 'companies'] };

const INTERVALS: readonly BillingInterval[] = ['monthly', 'sixMonth', 'yearly'];
const PRICE_FIELD = { monthly: 'stripeMonthlyPriceId', sixMonth: 'stripeSixMonthPriceId', yearly: 'stripeYearlyPriceId' } as const;

/** Se o plano ou o ciclo diminui, vale a regra de descer: o que já foi pago não é trocado por algo menor. */
export function planChangeTiming(current: PlanChoice, target: PlanChoice): PlanChangeTiming {
  const lower = PLAN_CODES.indexOf(target.planCode) < PLAN_CODES.indexOf(current.planCode)
    || INTERVALS.indexOf(target.interval) < INTERVALS.indexOf(current.interval);
  return lower ? PLAN_CHANGE_RULES.lower : PLAN_CHANGE_RULES.raise;
}

/** O plano e o ciclo a que um preço da Stripe pertence; undefined = preço que não é de plano nenhum. */
export function planOfPrice(plans: readonly BillingPlan[], priceId: string | undefined): (PlanChoice & { planId: string }) | undefined {
  if (!priceId) return undefined;
  for (const plan of plans) {
    const interval = INTERVALS.find((item) => plan[PRICE_FIELD[item]] === priceId);
    if (interval) return { planId: plan.id, planCode: plan.code, interval };
  }
  return undefined;
}

export const priceOfPlan = (plan: BillingPlan, interval: BillingInterval): string | undefined => plan[PRICE_FIELD[interval]];

/** Duração de um ciclo no agendamento da Stripe. */
export const INTERVAL_DURATION = {
  monthly: { interval: 'month', interval_count: 1 },
  sixMonth: { interval: 'month', interval_count: 6 },
  yearly: { interval: 'year', interval_count: 1 },
} as const satisfies Record<BillingInterval, { interval: 'month' | 'year'; interval_count: number }>;