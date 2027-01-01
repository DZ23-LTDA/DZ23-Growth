import { useQuery } from "@tanstack/react-query";

import { runtime } from "@/config/runtime";
import { BillingApiClient } from "@/services/billing/billing-api-client";

export const planChangeQueryKey = (companyId: string) => ["billing", "plan-change", companyId];

/** O plano que a Stripe cobra hoje e a troca em andamento. Só para quem cuida da assinatura. */
export function usePlanChange(companyId: string, enabled: boolean) {
  return useQuery({
    queryKey: planChangeQueryKey(companyId),
    queryFn: () => BillingApiClient.getPlanChange(),
    enabled: runtime.USE_REST_API && enabled && Boolean(companyId),
    retry: false,
  });
}
