import { useContext } from "react";

import {
  SubscriptionContext,
  type SubscriptionContextValue,
} from "@/features/billing/subscription-context";

export function useSubscription(): SubscriptionContextValue {
  const ctx = useContext(SubscriptionContext);
  if (!ctx) throw new Error("useSubscription deve ser usado dentro de <SubscriptionProvider>");
  return ctx;
}
