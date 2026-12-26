import { api } from "@/lib/api";
import type { BillingCycle, SubscriptionPlanId } from "@/types/subscription";
import type { PaymentProvider } from "@/types/checkout";
import type {
  CheckoutSessionRequest,
  CheckoutSessionResponse,
  PublicCheckoutSessionRequest,
  TrialVerificationResponse,
} from "@/types/checkout";

export type LicenseRuntimeStatus =
  | "active"
  | "trialing"
  | "grace_period"
  | "past_due"
  | "suspended"
  | "expired"
  | "canceled"
  | "no_license";

export interface BillingPlanDto {
  id: string;
  code: SubscriptionPlanId;
  name: string;
  status: "active" | "inactive" | "archived";
  stripeProductId?: string;
  stripeMonthlyPriceId?: string;
  stripeSixMonthPriceId?: string;
  stripeYearlyPriceId?: string;
  checkout?: {
    provider: Extract<PaymentProvider, "stripe"> | "none";
    environment?: "test" | "live" | "unknown";
    monthly: boolean;
    sixMonth?: boolean;
    yearly: boolean;
    providers?: Array<{
      provider: Extract<PaymentProvider, "stripe">;
      environment?: "test" | "live" | "unknown";
      monthly: boolean;
      sixMonth?: boolean;
      yearly: boolean;
    }>;
  };
  /** Preço em centavos por ciclo (fonte única, A01). Ausente em respostas antigas. */
  prices?: { monthly: number; sixMonth: number; yearly: number };
  limits: Record<string, number | null>;
  permissions: string[];
  createdAt: string;
  updatedAt: string;
}

export interface LicenseStatusDto {
  allowed: boolean;
  status: LicenseRuntimeStatus;
  reasonCode: string;
  planCode?: SubscriptionPlanId;
  expiresAt?: string;
  gracePeriodEndsAt?: string;
}

export interface FeatureCheckDto {
  allowed: boolean;
  featureKey: string;
  enabled: boolean;
  source: "plan" | "override" | "system" | "admin_bypass" | "none";
  license: LicenseStatusDto;
  reasonCode: string;
  limitValue?: number;
}

export interface PlanLimitsDto {
  allowed: boolean;
  limits: Record<string, number | null>;
  license: LicenseStatusDto;
  reasonCode: string;
}

export interface PortalSessionRequest {
  tenantId: string;
  companyId: string;
  returnUrl: string;
}

export interface PortalSessionResponse {
  portalSessionId: string;
  url: string;
}

export interface PaymentReconciliationResponse {
  reconciled: boolean;
  paymentStatus: "paid" | "pending" | "expired" | "not_found";
}

export interface PausedGenerationItem {
  kind: "contrato" | "recorrencia" | "pix_automatico";
  id: string;
  label: string;
  /** AAAA-MM-DD */
  dueDate: string;
  /** AAAA-MM-DD: depois desse dia o Pix Automático não pode mais ser agendado. */
  confirmBy?: string;
}

export interface PausedGenerationDto {
  /** A empresa ainda está sem assinatura em dia. */
  paused: boolean;
  pausedAt: string | null;
  resumedAt: string | null;
  items: PausedGenerationItem[];
}

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

interface BackendCheckoutSession {
  checkoutSessionId?: string;
  sessionId?: string;
  url?: string;
  checkoutUrl?: string;
  provider?: PaymentProvider;
  expiresAt?: string;
}

function unwrap<T>(value: ApiEnvelope<T> | T): T {
  if (value && typeof value === "object" && "data" in value) {
    return (value as ApiEnvelope<T>).data as T;
  }
  return value as T;
}

function mapCheckoutSession(value: BackendCheckoutSession): CheckoutSessionResponse {
  const sessionId = value.checkoutSessionId ?? value.sessionId;
  const checkoutUrl = value.url ?? value.checkoutUrl;

  if (!sessionId || !checkoutUrl || !value.provider) {
    throw new Error("CHECKOUT_INVALID_RESPONSE");
  }

  return {
    sessionId,
    checkoutUrl,
    provider: value.provider,
    expiresAt: value.expiresAt,
  };
}

export const BillingApiClient = {
  async listPlans(): Promise<BillingPlanDto[]> {
    const result = await api.get<ApiEnvelope<{ plans: BillingPlanDto[] }>>("/api/billing/plans", {
      retry: false,
      skipAuth: true,
    });
    return unwrap(result).plans;
  },

  async getLicenseStatus(companyId?: string): Promise<LicenseStatusDto> {
    const result = await api.get<ApiEnvelope<LicenseStatusDto>>("/api/license/status", {
      query: { companyId },
      retry: false,
      skipGlobalErrorHandler: true,
    });
    return unwrap(result);
  },

  async getLicenseFeatures(companyId?: string): Promise<FeatureCheckDto[]> {
    const result = await api.get<ApiEnvelope<{ features: FeatureCheckDto[] }>>("/api/license/features", {
      query: { companyId },
      retry: false,
      skipGlobalErrorHandler: true,
    });
    return unwrap(result).features;
  },

  async getLicenseLimits(companyId?: string): Promise<PlanLimitsDto> {
    const result = await api.get<ApiEnvelope<PlanLimitsDto>>("/api/license/limits", {
      query: { companyId },
      retry: false,
      skipGlobalErrorHandler: true,
    });
    return unwrap(result);
  },

  async checkFeature(featureKey: string, companyId?: string): Promise<FeatureCheckDto> {
    const result = await api.post<ApiEnvelope<FeatureCheckDto>>(
      "/api/license/check-feature",
      { featureKey, companyId },
      { retry: false, skipGlobalErrorHandler: true },
    );
    return unwrap(result);
  },

  async getPausedGeneration(): Promise<PausedGenerationDto> {
    const result = await api.get<ApiEnvelope<PausedGenerationDto>>("/api/billing/paused-generation", {
      retry: false,
      skipGlobalErrorHandler: true,
    });
    return unwrap(result);
  },

  async confirmPausedGeneration(items: Array<Pick<PausedGenerationItem, "kind" | "id">>): Promise<PausedGenerationDto> {
    const result = await api.post<ApiEnvelope<PausedGenerationDto>>(
      "/api/billing/paused-generation/confirm",
      { items },
      { retry: false, skipGlobalErrorHandler: true },
    );
    return unwrap(result);
  },

  async createCheckoutSession(req: CheckoutSessionRequest): Promise<CheckoutSessionResponse> {
    const result = await api.post<ApiEnvelope<BackendCheckoutSession> | BackendCheckoutSession>(
      "/api/billing/checkout/session",
      req,
      { retry: false },
    );
    return mapCheckoutSession(unwrap(result));
  },

  async createPublicCheckoutSession(req: PublicCheckoutSessionRequest): Promise<CheckoutSessionResponse> {
    const result = await api.post<ApiEnvelope<BackendCheckoutSession> | BackendCheckoutSession>(
      "/api/billing/checkout/public-session",
      req,
      { retry: false, skipAuth: true },
    );
    return mapCheckoutSession(unwrap(result));
  },

  /** Manda ao e-mail o código que confirma o pedido de teste grátis. */
  async requestTrialVerification(req: { ownerEmail: string; document: string }): Promise<TrialVerificationResponse> {
    const result = await api.post<ApiEnvelope<TrialVerificationResponse>>(
      "/api/billing/checkout/trial-verification",
      req,
      { retry: false, skipAuth: true },
    );
    return unwrap(result);
  },

  async createPortalSession(req: PortalSessionRequest): Promise<PortalSessionResponse> {
    const result = await api.post<ApiEnvelope<PortalSessionResponse>>(
      "/api/billing/portal/session",
      req,
      { retry: false, skipGlobalErrorHandler: true },
    );
    return unwrap(result);
  },

  async reconcilePayment(req: { tenantId: string; companyId: string }): Promise<PaymentReconciliationResponse> {
    const result = await api.post<ApiEnvelope<PaymentReconciliationResponse>>(
      "/api/billing/reconcile",
      req,
      { retry: false, skipGlobalErrorHandler: true },
    );
    return unwrap(result);
  },
};

export function intervalFromCycle(cycle: BillingCycle): BillingCycle {
  return cycle;
}
