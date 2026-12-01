/**
 * Subscription / Billing — DZ23.
 *
 * Frontend types preparados para persistência backend. Espelham o schema
 * planejado: subscriptions, plan_features, module_access, licenses,
 * license_limits, user_entitlements, feature_flags.
 */

export type SubscriptionPlanId = "starter" | "professional" | "business" | "enterprise";
export type BillingCycle = "monthly" | "sixMonth" | "yearly";
export type LicenseStatus =
  | "active"
  | "trialing"
  | "past_due"
  | "canceled"
  | "grace_period"
  | "pending_downgrade"
  | "suspended"
  | "expired"
  | "no_license";

export type FeatureAvailability = "included" | "premium" | "enterprise" | "not_included";

export interface PlanPrice {
  /** Preço mensal cobrado mensalmente (BRL). 0 = gratuito. null = preço ainda não configurado. */
  monthly: number | null;
  /** Preço mensal quando cobrado anualmente (BRL), mantido para compatibilidade. */
  yearlyMonthly: number | null;
  /** Total anual (BRL). */
  yearlyTotal: number | null;
  /** Total semestral (BRL). */
  sixMonthTotal: number | null;
  /** Equivalente mensal do total semestral (BRL). */
  sixMonthMonthly: number | null;
  /** Desconto aplicado no ciclo semestral (fração 0..1). */
  sixMonthDiscount: number;
  /** Desconto aplicado no ciclo anual (fração 0..1). */
  yearlyDiscount: number;
}

export interface PlanFeature {
  /** Chave estável — usada por FeatureFlag e pela tabela de comparação. */
  id: string;
  label: string;
  /** Grupo lógico na tabela de comparação. */
  group: string;
  /** Como o recurso aparece em cada plano. */
  availability: Record<SubscriptionPlanId, FeatureAvailability>;
  /** Descrição curta (tooltip). */
  hint?: string;
}

export interface ModuleAccess {
  moduleId: string;
  planId: SubscriptionPlanId;
  /** null = ilimitado. */
  seats: number | null;
  /** Recursos avançados do módulo liberados. */
  advanced?: boolean;
}

export interface LicenseLimits {
  seats: number | null;
  companies: number | null;
  contacts: number | null;
  automations: number | null;
  apiCallsPerMonth: number | null;
  storageGb: number | null;
}

export interface License {
  planId: SubscriptionPlanId;
  billingCycle: BillingCycle;
  status: LicenseStatus;
  seatsInUse: number;
  limits: LicenseLimits;
  /** Módulos liberados por este plano. */
  modules: string[];
  /** Feature flags computadas — snapshot do que está ligado. */
  flags: Record<string, boolean>;
}

export interface UserEntitlement {
  userId: string;
  /** Permissões efetivas concedidas ao usuário pelo plano + role. */
  features: string[];
}

export type FeatureFlag =
  | "crm.enabled"
  | "agenda.enabled"
  | "finance.enabled"
  | "finance.advanced"
  | "contracts.enabled"
  | "pdv.enabled"
  | "inventory.enabled"
  | "sofia.enabled"
  | "sofia.corporate"
  | "automation.enabled"
  | "automation.advanced"
  | "whatsapp.enabled"
  | "documents.enabled"
  | "reports.enabled"
  | "dashboards.enabled"
  | "api.enabled"
  | "api.unlimited"
  | "integrations.enabled"
  | "multi_company.enabled"
  | "team.enabled"
  | "lgpd.enabled"
  | "audit.enabled"
  | "backup.enabled"
  | "pwa.enabled"
  | "push.enabled"
  | "offline.enabled";

export interface SubscriptionPlan {
  id: SubscriptionPlanId;
  name: string;
  tagline: string;
  emoji: string;
  price: PlanPrice;
  /** Lista curta de highlights exibida no card do plano. */
  highlights: string[];
  /** IDs de módulos incluídos (marketplace). */
  modules: string[];
  /** Limites duros aplicados pela licença. */
  limits: LicenseLimits;
  /** Feature flags default deste plano. */
  flags: Partial<Record<FeatureFlag, boolean>>;
  /** Faixa de colaboradores recomendada — usado pelo configurador. */
  recommendedSeats: { min: number; max: number };
  /**
   * Faixa de faturamento anual sugerida (DEC-67), lida da matriz. Só orienta a
   * escolha: o dono declara o faturamento e nenhum uso é bloqueado por ela.
   */
  revenueBand?: string;
  cta: string;
  popular?: boolean;
}

export interface Subscription {
  companyId: string;
  planId: SubscriptionPlanId;
  billingCycle: BillingCycle;
  status: LicenseStatus;
  seats: number;
  /** ISO date da próxima renovação. */
  renewsAt: string | null;
  /** Se pending_downgrade, para qual plano cai no fim do ciclo. */
  pendingPlanId?: SubscriptionPlanId | null;
}

export interface UpgradePreview {
  fromPlan: SubscriptionPlan;
  toPlan: SubscriptionPlan;
  billingCycle: BillingCycle;
  /** Recursos novos que serão liberados. */
  unlockedFeatures: PlanFeature[];
  /** Recursos perdidos (downgrade). */
  lostFeatures: PlanFeature[];
  /** Delta financeiro. */
  monthlyDelta: number | null;
  yearlyDelta: number | null;
  /** Economia anual comparada ao mensal. */
  yearlySavings: number | null;
  isDowngrade: boolean;
}
