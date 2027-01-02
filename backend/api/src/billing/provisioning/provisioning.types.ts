import type { BillingInterval, BillingPlanCode } from '../billing.types.js';
import type { DatabaseService } from '../../database/index.js';
import type { MembershipRole } from '../../membership/index.js';
import type { StripeSubscriptionSnapshot } from '../stripe-subscription-snapshot.js';

export type SelfServePlanCode = BillingPlanCode;

export type SelfServeConsent = {
  termsAcceptedAt: string;
  termsVersion: string;
  privacyAcceptedAt: string;
  privacyVersion: string;
  /** Quando o servidor recebeu o aceite (D6b): carimbo próprio, não o do navegador. */
  consentReceivedAt?: string;
};

export type PublicCheckoutInput = SelfServeConsent & {
  ownerEmail: string;
  ownerName: string;
  companyName: string;
  planCode: SelfServePlanCode;
  interval: BillingInterval;
  successUrl: string;
  cancelUrl: string;
  phone?: string | undefined;
  /** Reserva do teste grátis (billing/trial-claims). */
  trialClaimId?: string | undefined;
};

export type PublicCheckoutSessionInput = PublicCheckoutInput & {
  tenantSlug: string;
  companySlug: string;
};

export type BillingOnboardingStatus =
  | 'pending'
  | 'provisioned'
  | 'email_sent'
  | 'email_skipped'
  /** The workspace exists but the first-access link never reached the customer. */
  | 'completed'
  | 'failed';

export type ProvisioningRecordRef = {
  id: string;
  slug?: string;
  name: string;
  status: string;
  tenantId?: string;
};

export type BillingOnboardingRecord = {
  id: string;
  checkoutSessionId: string;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  ownerEmail: string;
  ownerName: string;
  companyName: string;
  tenantSlug: string;
  companySlug: string;
  planCode: SelfServePlanCode;
  interval: BillingInterval;
  status: BillingOnboardingStatus;
  tenantId?: string;
  companyId?: string;
  userId?: string;
  workspaceId?: string;
  setupTokenHash?: string;
  setupTokenExpiresAt?: string;
  setupTokenConsumedAt?: string;
  profileOnboardingCompletedAt?: string;
  profileOnboardingCompletedBy?: string;
  emailStatus?: string;
  errorCode?: string;
  errorMessage?: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type ProvisionTenantSubscriptionInput = Omit<PublicCheckoutSessionInput, 'successUrl' | 'cancelUrl'> & {
  checkoutSessionId: string;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  /**
   * A assinatura como está na Stripe (F0-D6c): status, fim do teste e período
   * atual. Sem ela (Stripe fora), o teste local de TRIAL_DAYS vale até o
   * customer.subscription.updated trazer os valores reais.
   */
  stripeSubscription?: StripeSubscriptionSnapshot;
  /** F0-D6g: instante (ISO) da leitura de `stripeSubscription`, comparado ao marcador. */
  stripeSubscriptionReadAt?: string;
  source?: 'stripe_checkout';
  /** Contratação sem teste grátis; sem a leitura da Stripe, nasce incompleta, nunca em teste. */
  withoutTrial?: boolean;
};

export type ProvisionTenantSubscriptionResult = {
  tenantId: string;
  companyId: string;
  userId: string;
  workspaceId: string;
  status: BillingOnboardingStatus;
  emailStatus: 'sent' | 'skipped' | 'failed';
};

export type CompleteOnboardingInput = {
  token: string;
  password: string;
};

export type CompleteOnboardingResult = {
  completed: true;
  loginUrl: string;
};

export interface ProvisioningEmailSender {
  sendFirstAccess(input: {
    to: string;
    name: string;
    companyName: string;
    setupUrl: string;
  }): Promise<{ status: 'sent' | 'skipped' | 'failed'; reasonCode?: string }>;
}

type FirstAccessKey = { id: string; tenantId: string; companyId: string; setupTokenHash: string; now: Date };
export type FirstAccessClaim = FirstAccessKey & { setupTokenExpiresAt: Date; staleBefore: Date };
export type FirstAccessOutcome = FirstAccessKey & { emailStatus: 'sent' | 'skipped' | 'failed'; errorCode?: string };

export interface BillingProvisioningRepository {
  /** O mesmo repositório, gravando na transação já aberta em database. */
  inDatabase(database: DatabaseService): BillingProvisioningRepository;
  withProvisioningLock<T>(
    input: { ownerEmail: string; checkoutSessionId: string },
    handler: (repository: BillingProvisioningRepository) => Promise<T>,
  ): Promise<T>;
  findTenantBySlug(slug: string): Promise<ProvisioningRecordRef | undefined>;
  createTenant(input: { slug: string; name: string }): Promise<ProvisioningRecordRef>;
  findCompanyBySlug(tenantId: string, slug: string): Promise<ProvisioningRecordRef | undefined>;
  createCompany(input: { tenantId: string; slug: string; name: string }): Promise<ProvisioningRecordRef>;
  findUserByEmail(email: string): Promise<ProvisioningRecordRef | undefined>;
  createPendingUser(input: { email: string; name: string }): Promise<ProvisioningRecordRef>;
  activateUser(userId: string): Promise<void>;
  ensureTenantMembership(input: { tenantId: string; userId: string; role: MembershipRole }): Promise<void>;
  ensureCompanyMembership(input: { tenantId: string; companyId: string; userId: string; role: MembershipRole }): Promise<void>;
  ensureWorkspace(input: { tenantId: string; companyId: string; slug: string; name: string }): Promise<ProvisioningRecordRef>;
  getOnboardingByCheckoutSession(checkoutSessionId: string): Promise<BillingOnboardingRecord | undefined>;
  getOpenOnboardingByOwnerEmail(ownerEmail: string): Promise<BillingOnboardingRecord | undefined>;
  getOnboardingBySetupTokenHash(setupTokenHash: string): Promise<BillingOnboardingRecord | undefined>;
  saveOnboardingRequest(record: BillingOnboardingRecord): Promise<BillingOnboardingRecord>;
  /**
   * Reserva o envio do primeiro acesso e troca o link, numa instrução só. undefined = não há o que enviar agora: já saiu, a pessoa já entrou,
   * ou outro envio começou depois de `staleBefore`.
   */
  claimFirstAccessEmail(input: FirstAccessClaim): Promise<BillingOnboardingRecord | undefined>;
  /** Grava o resultado do envio só se o link ainda é o dele. Quem já entrou continua com o cadastro concluído. */
  finishFirstAccessEmail(input: FirstAccessOutcome): Promise<void>;
  markOnboardingCompleted(input: {
    id: string;
    tenantId: string;
    companyId: string;
    consumedAt: Date;
  }): Promise<void>;
  getLatestOnboardingByCompany(input: {
    tenantId: string;
    companyId: string;
  }): Promise<BillingOnboardingRecord | undefined>;
  markProfileOnboardingCompleted(input: {
    id: string;
    tenantId: string;
    companyId: string;
    actorId: string;
    completedAt: Date;
  }): Promise<BillingOnboardingRecord>;
}

export type ProfileOnboardingStatus = {
  onboardingRequired: boolean;
  nextRoute: '/onboarding' | null;
  completedAt: string | null;
};

export type CompleteProfileOnboardingResult = ProfileOnboardingStatus & {
  completed: true;
};
