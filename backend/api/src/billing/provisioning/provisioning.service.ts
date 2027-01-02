import { createHash, randomBytes } from 'node:crypto';

import { DefaultPasswordHashPolicy, RangeBreachedPasswordChecker } from '../../auth/index.js';
import { TRIAL_DAYS } from '../../../../shared/src/plan-matrix.js';
import { BillingSubscriptionStripeIdConflictError } from '../repositories/billing.repository.js';
import { initialSubscriptionStatus } from '../subscription-marker.js';

import type { ConsentEvidence, ConsentOriginRecorder } from '../consents/consent-origin.js';
import type { AccountChangeService, BreachedPasswordChecker, PasswordHashPolicy, PasswordVerifier } from '../../auth/index.js';
import type { BillingRepository } from '../repositories/index.js';
import type { BillingSubscription, SubscriptionStatus } from '../billing.types.js';
import type {
  BillingOnboardingRecord,
  BillingOnboardingStatus,
  BillingProvisioningRepository,
  CompleteOnboardingInput,
  CompleteOnboardingResult,
  CompleteProfileOnboardingResult,
  ProvisioningEmailSender,
  ProvisioningRecordRef,
  ProvisionTenantSubscriptionInput,
  ProvisionTenantSubscriptionResult,
  ProfileOnboardingStatus,
  PublicCheckoutInput,
  PublicCheckoutSessionInput,
} from './provisioning.types.js';
import type { TrialClaimService } from '../trial-claims/trial-claim.service.js';

export type BillingProvisioningServiceOptions = {
  repository: BillingProvisioningRepository;
  billingRepository: BillingRepository;
  passwordVerifier: PasswordVerifier;
  emailSender: ProvisioningEmailSender;
  appPublicUrl: string;
  passwordPolicy?: PasswordHashPolicy;
  /** Quem já usou o teste grátis. Sem isto nenhum teste é dado (falha fechada). */
  trialClaims?: TrialClaimService;
  /** Guarda a origem do aceite dos termos. Sem isto a contratação não segue (falha fechada). */
  consentOrigins?: ConsentOriginRecorder;
};

export class BillingProvisioningService {
  private readonly passwordPolicy: PasswordHashPolicy;

  constructor(private readonly options: BillingProvisioningServiceOptions) {
    this.passwordPolicy = options.passwordPolicy ?? new DefaultPasswordHashPolicy();
  }

  /** Só com e-mail confirmado e documento nunca usado existe teste grátis. */
  get trialClaims(): TrialClaimService {
    if (this.options.trialClaims) return this.options.trialClaims;
    throw new BillingProvisioningError('BILLING_TRIAL_VERIFICATION_UNAVAILABLE', 'O teste grátis está fora do ar no momento. Tente de novo em instantes.', 503);
  }

  /** Grava de onde veio o aceite, ANTES de a pessoa receber o endereço de pagamento. */
  async recordConsentOrigin(evidence: ConsentEvidence): Promise<void> {
    if (!this.options.consentOrigins) throw new BillingProvisioningError('BILLING_CONSENT_RECORD_UNAVAILABLE', 'Consent record is unavailable.', 503);
    await this.options.consentOrigins.record(evidence);
  }

  preparePublicCheckout(input: PublicCheckoutInput): PublicCheckoutSessionInput {
    const ownerEmail = normalizeEmail(input.ownerEmail);
    const ownerName = normalizeName(input.ownerName, 'Responsável');
    const companyName = normalizeName(input.companyName, 'Workspace DZ23');
    const checkoutSlug = createPublicCheckoutSlug(slugify(companyName));

    return {
      ...input,
      ownerEmail,
      ownerName,
      companyName,
      tenantSlug: checkoutSlug,
      companySlug: checkoutSlug,
      ...(input.phone ? { phone: input.phone.trim() } : {}),
    };
  }

  async ensurePublicCheckoutAllowed(input: PublicCheckoutInput): Promise<void> {
    await this.ensureOwnerEmailCanStartSelfServe(input.ownerEmail);
  }

  async provisionFromCheckout(input: ProvisionTenantSubscriptionInput): Promise<ProvisionTenantSubscriptionResult> {
    return this.provisionSelfServeSubscription({
      ...input,
      source: input.source ?? 'stripe_checkout',
    });
  }

  private async ensureOwnerEmailCanStartSelfServe(ownerEmailInput: string): Promise<void> {
    const ownerEmail = normalizeEmail(ownerEmailInput);
    const existingOnboarding = await this.options.repository.getOpenOnboardingByOwnerEmail(ownerEmail);
    if (existingOnboarding) {
      throw new BillingProvisioningError(
        'BILLING_ONBOARDING_EMAIL_PENDING',
        'Este e-mail já tem um cadastro esperando a criação da senha. Abra o convite que enviamos por e-mail; se não chegou, fale com o suporte.',
        409,
      );
    }
    const existingUser = await this.options.repository.findUserByEmail(ownerEmail);
    if (!existingUser) {
      return;
    }

    if (existingUser.status === 'pending') {
      throw new BillingProvisioningError(
        'BILLING_ONBOARDING_EMAIL_PENDING',
        'Este e-mail já tem um cadastro esperando a criação da senha. Abra o convite que enviamos por e-mail; se não chegou, fale com o suporte.',
        409,
      );
    }

    throw new BillingProvisioningError(
      'BILLING_ONBOARDING_EMAIL_ALREADY_REGISTERED',
      'Este e-mail já possui acesso ao DZ23. Entre com a sua conta ou recupere a senha.',
      409,
    );
  }

  private async assertOwnerEmailCanProvision(
    input: SelfServeProvisioningInput,
    repository: BillingProvisioningRepository,
    existing: BillingOnboardingRecord | undefined,
  ): Promise<ProvisioningRecordRef | undefined> {
    const ownerOnboarding = await repository.getOpenOnboardingByOwnerEmail(input.ownerEmail);
    if (ownerOnboarding && ownerOnboarding.checkoutSessionId !== input.checkoutSessionId) {
      throw new BillingProvisioningError(
        'BILLING_ONBOARDING_EMAIL_PENDING',
        'Este e-mail já tem um cadastro esperando a criação da senha. Abra o convite que enviamos por e-mail; se não chegou, fale com o suporte.',
        409,
      );
    }

    const existingUser = await repository.findUserByEmail(input.ownerEmail);
    if (!existingUser) {
      return undefined;
    }

    if (existingUser.status !== 'pending') {
      throw new BillingProvisioningError(
        'BILLING_ONBOARDING_EMAIL_ALREADY_REGISTERED',
        'Este e-mail já possui acesso ao DZ23. Entre com a sua conta ou recupere a senha.',
        409,
      );
    }

    if (!existing && !ownerOnboarding) {
      throw new BillingProvisioningError(
        'BILLING_ONBOARDING_EMAIL_PENDING',
        'Este e-mail já tem um cadastro esperando a criação da senha. Abra o convite que enviamos por e-mail; se não chegou, fale com o suporte.',
        409,
      );
    }

    return existingUser;
  }

  /**
   * F0-D6h (auditoria da D6g): o id Stripe já é de uma assinatura de outra empresa → 409 ANTES
   * de criar qualquer coisa (onboarding, tenant, empresa, usuário, customer). A gravação dos
   * billing_customers não está na transação do provisionamento; lançar só lá adiante deixava
   * órfãos. A checagem sob a trava do id Stripe (writeSubscription) continua para a corrida.
   * Reentrega do mesmo checkout (a assinatura já é da empresa destes slugs) segue normal.
   */
  private async assertStripeSubscriptionNotTaken(
    input: SelfServeProvisioningInput,
    repository: BillingProvisioningRepository,
  ): Promise<void> {
    if (!input.stripeSubscriptionId) return;
    const taken = await this.options.billingRepository.getSubscriptionByStripeId(input.stripeSubscriptionId);
    if (!taken) return;
    const tenant = await repository.findTenantBySlug(input.tenantSlug);
    const company = tenant ? await repository.findCompanyBySlug(tenant.id, input.companySlug) : undefined;
    if (!tenant || !company || taken.tenantId !== tenant.id || taken.companyId !== company.id) {
      throw new BillingSubscriptionStripeIdConflictError();
    }
  }

  private async provisionSelfServeSubscription(input: SelfServeProvisioningInput): Promise<ProvisionTenantSubscriptionResult> {
    const normalizedInput = normalizeProvisioningInput(input);
    const provisioned = await this.options.repository.withProvisioningLock({
      ownerEmail: normalizedInput.ownerEmail,
      checkoutSessionId: normalizedInput.checkoutSessionId,
    }, (repository) => this.provisionSelfServeSubscriptionLocked(normalizedInput, repository));
    return this.deliverFirstAccess(provisioned);
  }

  /**
   * O e-mail de primeiro acesso, com o cadastro já gravado e sem trava nem transação aberta. O cadastro gravado sem envio concluído É a
   * intenção: se o processo cair ou o provedor falhar, a próxima entrega do mesmo checkout envia, com link novo (só o último vale). Um envio
   * por vez; o que já saiu não sai de novo.
   */
  private async deliverFirstAccess(record: ProvisionedOnboarding): Promise<ProvisionTenantSubscriptionResult> {
    const result = (status: BillingOnboardingStatus, email: DeliveredEmailStatus): ProvisionTenantSubscriptionResult => ({
      tenantId: record.tenantId, companyId: record.companyId, userId: record.userId, workspaceId: record.workspaceId, status, emailStatus: email,
    });
    if (record.status === 'completed') return result(record.status, deliveredEmailStatus(record.emailStatus) ?? 'sent');
    const delivered = deliveredEmailStatus(record.emailStatus);
    if (delivered && delivered !== 'failed') return result(record.status, delivered);

    const setup = createSetupToken();
    const now = new Date();
    const key = { id: record.id, tenantId: record.tenantId, companyId: record.companyId, setupTokenHash: setup.hash };
    const claimed = await this.options.repository.claimFirstAccessEmail({
      ...key, now, setupTokenExpiresAt: new Date(now.getTime() + 72 * 60 * 60 * 1000), staleBefore: new Date(now.getTime() - FIRST_ACCESS_SEND_STALE_MS),
    });
    if (!claimed) {
      throw new BillingProvisioningError('BILLING_FIRST_ACCESS_EMAIL_IN_PROGRESS', 'O e-mail de primeiro acesso está sendo enviado. Tente de novo em instantes.', 503);
    }
    const delivery = await this.options.emailSender.sendFirstAccess({
      to: claimed.ownerEmail,
      name: claimed.ownerName,
      companyName: claimed.companyName,
      setupUrl: `${this.options.appPublicUrl.replace(/\/$/u, '')}/onboarding/first-login?token=${encodeURIComponent(setup.token)}`,
    }).catch(() => ({ status: 'failed' as const, reasonCode: 'EMAIL_PROVIDER_UNREACHABLE' }));
    await this.options.repository.finishFirstAccessEmail({
      ...key, now: new Date(), emailStatus: delivery.status, ...(delivery.reasonCode ? { errorCode: delivery.reasonCode } : {}),
    });
    return result(delivery.status === 'sent' ? 'email_sent' : delivery.status === 'skipped' ? 'email_skipped' : 'provisioned', delivery.status);
  }

  private async provisionSelfServeSubscriptionLocked(
    input: SelfServeProvisioningInput,
    repository: BillingProvisioningRepository,
  ): Promise<ProvisionedOnboarding> {
    const existing = await repository.getOnboardingByCheckoutSession(input.checkoutSessionId);
    if (existing?.tenantId && existing.companyId && existing.userId && existing.workspaceId) {
      return { ...existing, tenantId: existing.tenantId, companyId: existing.companyId, userId: existing.userId, workspaceId: existing.workspaceId };
    }

    await this.assertStripeSubscriptionNotTaken(input, repository);
    const existingUser = await this.assertOwnerEmailCanProvision(input, repository, existing);
    // Só a sessão que ainda tem a reserva vira conta com teste; daqui em diante ele está usado, mesmo que a
    // conta seja apagada. Reentrega do mesmo checkout passa de novo.
    if (input.trialClaimId) await this.trialClaims.grant(input.trialClaimId, input.checkoutSessionId);
    const reservationNow = new Date().toISOString();
    const reservation = existing ?? await repository.saveOnboardingRequest({
      id: crypto.randomUUID(),
      checkoutSessionId: input.checkoutSessionId,
      ...(input.stripeCustomerId ? { stripeCustomerId: input.stripeCustomerId } : {}),
      ...(input.stripeSubscriptionId ? { stripeSubscriptionId: input.stripeSubscriptionId } : {}),
      ownerEmail: input.ownerEmail,
      ownerName: input.ownerName,
      companyName: input.companyName,
      tenantSlug: input.tenantSlug,
      companySlug: input.companySlug,
      planCode: input.planCode,
      interval: input.interval,
      status: 'pending',
      metadata: consentMetadata(input),
      createdAt: reservationNow,
      updatedAt: reservationNow,
    });

    const tenant = await repository.findTenantBySlug(input.tenantSlug)
      ?? await repository.createTenant({ slug: input.tenantSlug, name: input.companyName });
    const company = await repository.findCompanyBySlug(tenant.id, input.companySlug)
      ?? await repository.createCompany({ tenantId: tenant.id, slug: input.companySlug, name: input.companyName });
    const user = existingUser
      ?? await repository.createPendingUser({ email: input.ownerEmail, name: input.ownerName });

    await repository.ensureTenantMembership({ tenantId: tenant.id, userId: user.id, role: 'tenant_owner' });
    await repository.ensureCompanyMembership({
      tenantId: tenant.id,
      companyId: company.id,
      userId: user.id,
      role: 'company_owner',
    });
    const workspace = await repository.ensureWorkspace({
      tenantId: tenant.id,
      companyId: company.id,
      slug: input.companySlug,
      name: input.companyName,
    });

    const plan = await this.options.billingRepository.getPlanByCode(input.planCode);
    if (!plan) {
      throw new BillingProvisioningError('BILLING_PLAN_NOT_FOUND', 'Este plano não está disponível.');
    }

    const customer = await this.options.billingRepository.saveCustomer({
      id: crypto.randomUUID(),
      tenantId: tenant.id,
      companyId: company.id,
      ...(input.stripeCustomerId ? { stripeCustomerId: input.stripeCustomerId } : {}),
      email: input.ownerEmail,
      name: input.ownerName,
      status: 'active',
      metadata: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    // D19: o checkout público sempre abre o teste grátis (trial_period_days na
    // Stripe). F0-D6c: status, fim do teste e período vêm da assinatura na
    // Stripe; sem ela, nasce 'trialing' com TRIAL_DAYS e o webhook corrige.
    // F0-D6d (Codex D6c): se a Stripe informou um status, ele vale como veio —
    // cancelada, incompleta, em atraso ou não paga não vira teste grátis local.
    // O prazo local de TRIAL_DAYS só entra quando a leitura falhou (sem status)
    // ou quando a Stripe diz 'trialing' sem trial_end.
    const subscriptionCreatedAt = new Date();
    const stripe = input.stripeSubscription ?? {};
    const billing = this.options.billingRepository;
    // F0-D6f (MÉDIO, Codex/Qwen da D6e): a gravação da assinatura fica sob a trava do id
    // Stripe — a mesma do webhook. Dentro dela: se a assinatura já existe (reentrega), fica a
    // existente; se o deleted chegou antes (marcador), ela nasce encerrada, não em teste.
    const writeSubscription = async (): Promise<BillingSubscription> => {
      const existingSubscription = input.stripeSubscriptionId
        ? await billing.getSubscriptionByStripeId(input.stripeSubscriptionId)
        : undefined;
      if (existingSubscription && existingSubscription.tenantId === tenant.id && existingSubscription.companyId === company.id) {
        return existingSubscription;
      }
      // F0-D6g: o id Stripe já é de uma assinatura de outra empresa: erro próprio (409), não 503
      // (a gravação bateria no índice único e a Stripe reenviaria por 3 dias à toa).
      if (existingSubscription) throw new BillingSubscriptionStripeIdConflictError();
      const marker = input.stripeSubscriptionId
        ? await billing.getSubscriptionTombstone(input.stripeSubscriptionId)
        : undefined;
      // F0-D6f: encerrado antes (marcador) vence. F0-D6g: status que restringe o acesso no
      // marcador vale se for mais recente que a leitura da Stripe (no empate, o mais restritivo).
      const subscriptionStatus: SubscriptionStatus = initialSubscriptionStatus({
        marker,
        snapshotStatus: stripe.status,
        snapshotReadAt: input.stripeSubscriptionReadAt,
        fallback: input.withoutTrial ? 'incomplete' : 'trialing',
      });
      const trialEndsAt = stripe.trialEndsAt
        ?? (subscriptionStatus === 'trialing' ? new Date(subscriptionCreatedAt.getTime() + TRIAL_DAYS * DAY_MS).toISOString() : undefined);
      return billing.saveSubscription({
        id: crypto.randomUUID(),
        tenantId: tenant.id,
        companyId: company.id,
        billingCustomerId: customer.id,
        planId: plan.id,
        ...(input.stripeSubscriptionId ? { stripeSubscriptionId: input.stripeSubscriptionId } : {}),
        status: subscriptionStatus,
        interval: input.interval,
        ...(trialEndsAt ? { trialEndsAt } : {}),
        ...(stripe.currentPeriodStart ? { currentPeriodStart: stripe.currentPeriodStart } : {}),
        ...(stripe.currentPeriodEnd ? { currentPeriodEnd: stripe.currentPeriodEnd } : {}),
        ...(subscriptionStatus === 'canceled' ? { canceledAt: subscriptionCreatedAt.toISOString() } : {}),
        // F0-D6g: evento mais antigo que o marcador não muda mais a assinatura.
        ...(marker?.stripeEventCreatedAt ? { lastStripeEventAt: marker.stripeEventCreatedAt } : {}),
        cancelAtPeriodEnd: stripe.cancelAtPeriodEnd ?? false,
        createdAt: subscriptionCreatedAt.toISOString(),
        updatedAt: subscriptionCreatedAt.toISOString(),
      });
    };
    const subscription = input.stripeSubscriptionId
      ? await billing.withSubscriptionLock({ stripeSubscriptionId: input.stripeSubscriptionId }, writeSubscription)
      : await writeSubscription();
    // Auditoria DeepSeek (D6c O6): teste mais longo que o do plano (extensão no
    // painel da Stripe) é aceito, mas fica registrado.
    if (stripe.trialEndsAt && trialLongerThanPlan(stripe.trialEndsAt, subscriptionCreatedAt)) {
      await this.options.billingRepository.recordBillingEvent({
        id: crypto.randomUUID(),
        tenantId: tenant.id,
        companyId: company.id,
        eventType: 'trial_longer_than_plan',
        status: 'recorded',
        reasonCode: 'STRIPE_TRIAL_LONGER_THAN_PLAN',
        metadata: { trialEndsAt: stripe.trialEndsAt, trialDays: TRIAL_DAYS, ...(input.stripeSubscriptionId ? { stripeSubscriptionId: input.stripeSubscriptionId } : {}) },
        createdAt: new Date().toISOString(),
      });
    }

    const now = new Date().toISOString();
    const scope = { tenantId: tenant.id, companyId: company.id, userId: user.id, workspaceId: workspace.id };
    const provisioned = await repository.saveOnboardingRequest({
      id: reservation.id,
      checkoutSessionId: input.checkoutSessionId,
      ...(input.stripeCustomerId ? { stripeCustomerId: input.stripeCustomerId } : {}),
      ...(input.stripeSubscriptionId ? { stripeSubscriptionId: input.stripeSubscriptionId } : {}),
      ownerEmail: input.ownerEmail,
      ownerName: input.ownerName,
      companyName: input.companyName,
      tenantSlug: input.tenantSlug,
      companySlug: input.companySlug,
      planCode: input.planCode,
      interval: input.interval,
      status: 'provisioned',
      ...scope,
      metadata: {
        billingCustomerId: customer.id,
        subscriptionId: subscription.id,
        ...consentMetadata(input),
      },
      createdAt: reservation.createdAt,
      updatedAt: now,
    });

    await this.options.billingRepository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: tenant.id,
      companyId: company.id,
      eventType: 'tenant_subscription_provisioned',
      status: 'processed',
      metadata: {
        planCode: input.planCode,
        interval: input.interval,
        checkoutSessionId: input.checkoutSessionId,
        ...consentMetadata(input),
      },
      createdAt: now,
    });

    return { ...provisioned, ...scope };
  }

  async completeOnboarding(
    input: CompleteOnboardingInput,
    accounts: Pick<AccountChangeService, 'setOwnerPassword'>,
    breachedPasswords: BreachedPasswordChecker = new RangeBreachedPasswordChecker(),
  ): Promise<CompleteOnboardingResult> {
    const tokenHash = hashSetupToken(input.token);
    const record = await this.options.repository.getOnboardingBySetupTokenHash(tokenHash);
    if (!record?.userId || !record.tenantId || !record.companyId) {
      throw new BillingProvisioningError('ONBOARDING_TOKEN_INVALID', 'Este link não é válido.', 400);
    }
    if (record.setupTokenConsumedAt) {
      throw new BillingProvisioningError('ONBOARDING_TOKEN_CONSUMED', 'Este link já foi usado. Entre com a sua conta ou recupere a senha.', 400);
    }
    if (!record.setupTokenExpiresAt || new Date(record.setupTokenExpiresAt).getTime() < Date.now()) {
      throw new BillingProvisioningError('ONBOARDING_TOKEN_EXPIRED', 'Onboarding token expired.', 400);
    }

    const policy = this.passwordPolicy.validate({
      password: input.password,
      email: record.ownerEmail,
      userName: record.ownerName,
    });
    if (!policy.allowed) {
      throw new BillingProvisioningError('ONBOARDING_PASSWORD_INVALID', policy.message, 400);
    }
    if (await breachedPasswords.isBreached(input.password)) {
      throw new BillingProvisioningError('ONBOARDING_PASSWORD_INVALID', 'Esta senha já apareceu em vazamentos conhecidos. Escolha outra.', 400);
    }
    const passwordHash = await this.options.passwordVerifier.hashPassword(input.password);
    const { id, userId, tenantId, companyId } = record;
    // O link é consumido na mesma transação da senha: dois envios ao mesmo tempo gravam uma senha só.
    await accounts.setOwnerPassword({
      userId,
      passwordHash,
      consumeLink: async (database) => {
        const repository = database ? this.options.repository.inDatabase(database) : this.options.repository;
        try {
          await repository.markOnboardingCompleted({ id, tenantId, companyId, consumedAt: new Date() });
        } catch (error) {
          if ((error as { code?: unknown } | undefined)?.code !== 'ONBOARDING_COMPLETE_FAILED') throw error;
          throw new BillingProvisioningError('ONBOARDING_TOKEN_CONSUMED', 'Este link já foi usado. Entre com a sua conta ou recupere a senha.', 400);
        }
        await repository.activateUser(userId);
      },
    });
    await this.options.billingRepository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: record.tenantId,
      companyId: record.companyId,
      eventType: 'onboarding_completed',
      status: 'processed',
      metadata: { checkoutSessionId: record.checkoutSessionId },
      createdAt: new Date().toISOString(),
    });

    return {
      completed: true,
      loginUrl: `${this.options.appPublicUrl.replace(/\/$/u, '')}/auth/login`,
    };
  }

  async getProfileOnboardingStatus(input: {
    tenantId: string;
    companyId: string;
  }): Promise<ProfileOnboardingStatus> {
    const record = await this.options.repository.getLatestOnboardingByCompany(input);
    if (!record) {
      return { onboardingRequired: false, nextRoute: null, completedAt: null };
    }
    const completedAt = record.profileOnboardingCompletedAt ?? null;
    return {
      onboardingRequired: completedAt === null,
      nextRoute: completedAt === null ? '/onboarding' : null,
      completedAt,
    };
  }

  async completeProfileOnboarding(input: {
    tenantId: string;
    companyId: string;
    actorId: string;
  }): Promise<CompleteProfileOnboardingResult> {
    const record = await this.options.repository.getLatestOnboardingByCompany(input);
    if (!record) {
      throw new BillingProvisioningError(
        'PROFILE_ONBOARDING_NOT_FOUND',
        'Esta empresa não tem cadastro de perfil para completar.',
        404,
      );
    }
    const completed = record.profileOnboardingCompletedAt
      ? record
      : await this.options.repository.markProfileOnboardingCompleted({
          id: record.id,
          tenantId: input.tenantId,
          companyId: input.companyId,
          actorId: input.actorId,
          completedAt: new Date(),
        });
    return {
      completed: true,
      onboardingRequired: false,
      nextRoute: null,
      completedAt: completed.profileOnboardingCompletedAt ?? new Date().toISOString(),
    };
  }
}

/** Um envio que não terminou neste prazo caiu no meio: o próximo pode enviar. Maior que o tempo limite do provedor (10 s). */
const FIRST_ACCESS_SEND_STALE_MS = 60_000;

type DeliveredEmailStatus = ProvisionTenantSubscriptionResult['emailStatus'];
/** O cadastro com tudo criado: daqui em diante só falta o e-mail. */
type ProvisionedOnboarding = BillingOnboardingRecord & Required<Pick<BillingOnboardingRecord, 'tenantId' | 'companyId' | 'userId' | 'workspaceId'>>;

type SelfServeProvisioningInput = Omit<ProvisionTenantSubscriptionInput, 'source'> & {
  source: 'stripe_checkout';
};

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeName(value: string, fallback: string): string {
  return value.trim().replace(/\s+/gu, ' ') || fallback;
}

function normalizeProvisioningInput(input: SelfServeProvisioningInput): SelfServeProvisioningInput {
  const normalized = {
    ...input,
    ownerEmail: normalizeEmail(input.ownerEmail),
    ownerName: normalizeName(input.ownerName, 'Responsável'),
    companyName: normalizeName(input.companyName, 'Workspace DZ23'),
    tenantSlug: input.tenantSlug.trim(),
    companySlug: input.companySlug.trim(),
  };
  return input.phone ? { ...normalized, phone: input.phone.trim() } : normalized;
}

function consentMetadata(input: SelfServeProvisioningInput): Record<string, string> {
  return {
    source: input.source,
    termsAcceptedAt: input.termsAcceptedAt,
    termsVersion: input.termsVersion,
    privacyAcceptedAt: input.privacyAcceptedAt,
    privacyVersion: input.privacyVersion,
    ...(input.consentReceivedAt ? { consentReceivedAt: input.consentReceivedAt } : {}),
  };
}

function slugify(value: string): string {
  const base = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '')
    .slice(0, 48);
  return base || `dz23-${crypto.randomUUID().slice(0, 8)}`;
}

function createPublicCheckoutSlug(base: string): string {
  const suffix = randomBytes(4).toString('hex');
  const readableBase = base.replace(/-$/u, '').slice(0, 39).replace(/-$/u, '') || 'dz23';
  return `${readableBase}-${suffix}`;
}

function createSetupToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashSetupToken(token) };
}

function hashSetupToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function deliveredEmailStatus(value: string | undefined): DeliveredEmailStatus | undefined {
  return value === 'sent' || value === 'skipped' || value === 'failed' ? value : undefined;
}

export class BillingProvisioningError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 500) {
    super(message);
    this.name = 'BillingProvisioningError';
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Fim do teste além de TRIAL_DAYS (com 1 dia de folga para fuso e atraso do webhook). */
export function trialLongerThanPlan(trialEndsAt: string, from: Date): boolean {
  return new Date(trialEndsAt).getTime() - from.getTime() > (TRIAL_DAYS + 1) * DAY_MS;
}
