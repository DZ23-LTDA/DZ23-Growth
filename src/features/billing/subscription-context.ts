import { createContext } from "react";

import type {
  BillingPlanDto,
  BillingScope,
  FeatureCheckDto,
  LicenseRuntimeStatus,
  LicenseStatusDto,
  PlanLimitsDto,
  PortalSessionResponse,
  PaymentReconciliationResponse,
} from "@/services/billing/billing-api-client";
import type {
  BillingCycle,
  Subscription,
  SubscriptionPlan,
  SubscriptionPlanId,
  UpgradePreview,
} from "@/types/subscription";

export interface SubscriptionContextValue {
  ready: boolean;
  loading: boolean;
  subscription: Subscription;
  plan: SubscriptionPlan;
  billingPlans: BillingPlanDto[];
  licenseState: LicenseRuntimeStatus | "loading";
  licenseStatus: LicenseStatusDto | null;
  licenseError: string | null;
  features: FeatureCheckDto[];
  featureMap: Record<string, boolean>;
  limits: PlanLimitsDto | null;
  hasFeature: (featureKey?: string) => boolean;
  refresh: () => Promise<void>;
  reconcilePayment: () => Promise<PaymentReconciliationResponse>;
  createPortalSession: () => Promise<PortalSessionResponse>;
  buildPreview: (toPlanId: SubscriptionPlanId, cycle: BillingCycle) => UpgradePreview;
  /** Empresa dona da assinatura, para os pedidos de cobrança. */
  billingScope: BillingScope;
}

export const SubscriptionContext = createContext<SubscriptionContextValue | null>(null);
