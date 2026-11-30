/**
 * Feature Flags — resolvidas a partir do plano ativo.
 *
 * Toda funcionalidade que dependa de licença deve consultar `useFeatureFlag`.
 * Em modo API, a resolução real vem de `/api/license/features` e
 * `/api/license/check-feature` via `SubscriptionProvider`.
 */

import { useSubscription } from "@/features/billing/useSubscription";
import { PLAN_BY_ID } from "@/features/billing/catalog";
import type { FeatureFlag, SubscriptionPlanId } from "@/types/subscription";

export function resolveFlagsForPlan(
  planId: SubscriptionPlanId,
): Record<FeatureFlag, boolean> {
  const plan = PLAN_BY_ID[planId];
  const flags = plan.flags;
  return new Proxy({} as Record<FeatureFlag, boolean>, {
    get: (_t, prop: string) => Boolean(flags[prop as FeatureFlag]),
  });
}

export function useFeatureFlag(flag: FeatureFlag): boolean {
  const { subscription, featureMap } = useSubscription();
  if (flag in featureMap) return featureMap[flag] === true;
  return Boolean(PLAN_BY_ID[subscription.planId].flags[flag]);
}

export function useFeatureFlags(): Record<FeatureFlag, boolean> {
  const { subscription, featureMap } = useSubscription();
  const planFlags = resolveFlagsForPlan(subscription.planId);
  return new Proxy({} as Record<FeatureFlag, boolean>, {
    get: (_t, prop: string) => {
      if (prop in featureMap) return featureMap[prop] === true;
      return Boolean(planFlags[prop as FeatureFlag]);
    },
  });
}
