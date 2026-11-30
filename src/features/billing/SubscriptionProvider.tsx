import {
  useCallback,
  useMemo,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/hooks/useTenant";
import { PLAN_BY_ID, COMPARISON_FEATURES } from "@/features/billing/catalog";
import { isPlatformBypassRole } from "@/features/billing/licenseFeatures";
import {
  SubscriptionContext,
  type SubscriptionContextValue,
} from "@/features/billing/subscription-context";
import {
  BillingApiClient,
  type BillingPlanDto,
  type FeatureCheckDto,
  type LicenseStatusDto,
  type PlanLimitsDto,
} from "@/services/billing/billing-api-client";
import { runtime } from "@/config/runtime";
import type {
  BillingCycle,
  Subscription,
  SubscriptionPlanId,
  UpgradePreview,
} from "@/types/subscription";

const PLAN_ORDER: SubscriptionPlanId[] = ["starter", "professional", "business", "enterprise"];
const BILLING_CACHE_MS = 5 * 60_000;
const EMPTY_BILLING_PLANS: BillingPlanDto[] = [];
const EMPTY_FEATURES: FeatureCheckDto[] = [];

function tierIndex(id: SubscriptionPlanId): number {
  return PLAN_ORDER.indexOf(id);
}

function normalizePlanCode(value: unknown): SubscriptionPlanId {
  return typeof value === "string" && (PLAN_ORDER as string[]).includes(value)
    ? (value as SubscriptionPlanId)
    : "starter";
}

function subscriptionFromLicense(
  companyId: string,
  license: LicenseStatusDto | null,
): Subscription {
  return {
    companyId,
    planId: normalizePlanCode(license?.planCode),
    billingCycle: "monthly",
    status: license?.status === "no_license" ? "canceled" : (license?.status ?? "canceled"),
    seats: 1,
    renewsAt: license?.expiresAt ?? license?.gracePeriodEndsAt ?? null,
  };
}

export function SubscriptionProvider({ children }: { children: ReactNode }) {
  const { user, isAuthenticated, loading: authLoading } = useAuth();
  const { tenant } = useTenant();
  const queryClient = useQueryClient();
  const companyId = tenant.company.id;
  const tenantId = user?.tenantId ?? tenant.workspace.id;
  const userId = user?.id ?? null;
  const isPlatformBypass = isPlatformBypassRole(user?.role, user?.isPlatformAdmin);

  const changing = false;

  const billingPlansQuery = useQuery({
    queryKey: ["billing", "plans"],
    queryFn: BillingApiClient.listPlans,
    staleTime: BILLING_CACHE_MS,
    gcTime: BILLING_CACHE_MS,
    refetchOnMount: false,
    enabled: runtime.USE_REST_API && isAuthenticated,
    retry: false,
  });

  const licenseQuery = useQuery({
    queryKey: ["billing", "license", userId, companyId],
    queryFn: async () => {
      const [status, featureRows, planLimits] = await Promise.all([
        BillingApiClient.getLicenseStatus(companyId),
        BillingApiClient.getLicenseFeatures(companyId),
        BillingApiClient.getLicenseLimits(companyId),
      ]);
      return { status, features: featureRows, limits: planLimits };
    },
    enabled: runtime.USE_REST_API && !authLoading && isAuthenticated && Boolean(userId && companyId),
    staleTime: BILLING_CACHE_MS,
    gcTime: BILLING_CACHE_MS,
    retry: false,
    refetchOnMount: false,
  });

  const billingPlans = billingPlansQuery.data ?? EMPTY_BILLING_PLANS;
  const licenseLoadError = billingPlansQuery.error ?? licenseQuery.error;
  const licenseError =
    licenseLoadError instanceof Error
      ? licenseLoadError.message
      : licenseLoadError
        ? "LICENSE_LOAD_FAILED"
        : null;
  const licenseStatus: LicenseStatusDto | null = useMemo(
    () =>
      licenseQuery.data?.status ??
      (licenseError
        ? {
            allowed: false,
            status: "no_license",
            reasonCode: licenseError,
          }
        : null),
    [licenseError, licenseQuery.data?.status],
  );
  const features: FeatureCheckDto[] = licenseQuery.data?.features ?? EMPTY_FEATURES;
  const limits: PlanLimitsDto | null = licenseQuery.data?.limits ?? null;
  const loading =
    authLoading ||
    billingPlansQuery.isLoading ||
    (isAuthenticated && Boolean(userId && companyId) && licenseQuery.isLoading);

  const refresh = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["billing", "plans"] }),
      userId && companyId
        ? queryClient.invalidateQueries({ queryKey: ["billing", "license", userId, companyId] })
        : Promise.resolve(),
    ]);
  }, [companyId, queryClient, userId]);

  const load = useCallback(async () => {
    await refresh();
  }, [refresh]);

  const reconcilePayment = useCallback(async () => {
    if (!tenantId || !companyId) {
      throw new Error("BILLING_CONTEXT_UNAVAILABLE");
    }
    const result = await BillingApiClient.reconcilePayment({ tenantId, companyId });
    await refresh();
    return result;
  }, [companyId, refresh, tenantId]);

  const subscription = useMemo(
    () => subscriptionFromLicense(companyId, licenseStatus),
    [companyId, licenseStatus],
  );
  const plan = PLAN_BY_ID[subscription.planId] ?? PLAN_BY_ID.starter;
  const licenseState: SubscriptionContextValue["licenseState"] = loading
    ? "loading"
    : licenseStatus?.status ?? "no_license";

  const featureMap = useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const feature of features) {
      map[feature.featureKey] = feature.allowed && feature.enabled;
    }
    if (isPlatformBypass) {
      for (const feature of features) map[feature.featureKey] = true;
    }
    return map;
  }, [features, isPlatformBypass]);

  const hasFeature = useCallback(
    (featureKey?: string) => {
      if (!featureKey) return true;
      if (isPlatformBypass) return true;
      if (featureKey in featureMap) return featureMap[featureKey] === true;
      return false;
    },
    [featureMap, isPlatformBypass],
  );

  const buildPreview = useCallback(
    (toPlanId: SubscriptionPlanId, cycle: BillingCycle): UpgradePreview => {
      const from = PLAN_BY_ID[subscription.planId] ?? PLAN_BY_ID.starter;
      const to = PLAN_BY_ID[toPlanId];
      const isDowngrade = tierIndex(toPlanId) < tierIndex(subscription.planId);

      const unlocked = COMPARISON_FEATURES.filter(
        (f) =>
          f.availability[to.id] !== "not_included" &&
          f.availability[from.id] === "not_included",
      );
      const lost = COMPARISON_FEATURES.filter(
        (f) =>
          f.availability[from.id] !== "not_included" &&
          f.availability[to.id] === "not_included",
      );

      const monthlyDelta =
        from.price.monthly !== null && to.price.monthly !== null
          ? to.price.monthly - from.price.monthly
          : null;
      const yearlyDelta =
        from.price.yearlyTotal !== null && to.price.yearlyTotal !== null
          ? to.price.yearlyTotal - from.price.yearlyTotal
          : null;
      const yearlySavings =
        to.price.monthly !== null && to.price.yearlyTotal !== null
          ? to.price.monthly * 12 - to.price.yearlyTotal
          : null;

      return {
        fromPlan: from,
        toPlan: to,
        billingCycle: cycle,
        unlockedFeatures: unlocked,
        lostFeatures: lost,
        monthlyDelta,
        yearlyDelta,
        yearlySavings,
        isDowngrade,
      };
    },
    [subscription.planId],
  );

  const changePlan = useCallback(
    async (_toPlanId: SubscriptionPlanId, _cycle: BillingCycle) => {
      toast.info("A troca de plano agora passa pelo checkout seguro configurado.");
    },
    [],
  );

  const createPortalSession = useCallback(async () => {
    if (!tenantId || !companyId) {
      throw new Error("BILLING_CONTEXT_UNAVAILABLE");
    }
    return BillingApiClient.createPortalSession({
      tenantId,
      companyId,
      returnUrl: `${window.location.origin}/planos`,
    });
  }, [tenantId, companyId]);

  const value = useMemo<SubscriptionContextValue>(
    () => ({
      ready: !loading,
      loading,
      subscription,
      plan,
      billingPlans,
      licenseState,
      licenseStatus,
      licenseError,
      features,
      featureMap,
      limits,
      hasFeature,
      refresh: load,
      reconcilePayment,
      createPortalSession,
      buildPreview,
      changePlan,
      changing,
    }),
    [
      loading,
      subscription,
      plan,
      billingPlans,
      licenseState,
      licenseStatus,
      licenseError,
      features,
      featureMap,
      limits,
      hasFeature,
      load,
      reconcilePayment,
      createPortalSession,
      buildPreview,
      changePlan,
      changing,
    ],
  );

  return <SubscriptionContext.Provider value={value}>{children}</SubscriptionContext.Provider>;
}
