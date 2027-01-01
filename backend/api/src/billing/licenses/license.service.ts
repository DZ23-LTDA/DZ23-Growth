import { hasPaidTime } from './subscription-selection.js';

import type {
  BillingSubscription,
  LicenseStatus,
  LicenseValidationInput,
  LicenseValidationResult,
} from '../billing.types.js';
import type { BillingRepository } from '../repositories/index.js';

/**
 * Folga entre o fim do período (ou do teste) e o aviso do pagamento. A carência de pagamento atrasado só começa quando a Stripe avisa do
 * atraso; antes disso a regra não tem tolerância nenhuma, e a renovação em dia leva algum tempo para chegar.
 */
const PAYMENT_NOTICE_WAIT_MS = 24 * 3_600_000;

export class LicenseService {
  constructor(private readonly repository: BillingRepository) {}

  async validateLicense(input: LicenseValidationInput): Promise<LicenseValidationResult> {
    return (await this.validateGroupLicense(input)).license;
  }

  /**
   * A licença que vale para a empresa e de quem é a assinatura. A empresa adicional do mesmo grupo não tem assinatura própria
   * (DEC-67) e usa a de outra empresa dele, com a cota do plano COMPARTILHADA; quem tem assinatura própria responde por ela.
   */
  async validateGroupLicense(input: LicenseValidationInput): Promise<{ license: LicenseValidationResult; payerCompanyId: string }> {
    const resolved = await this.resolveGroupLicense(input);
    await this.recordValidation(input, resolved.license);
    return resolved;
  }

  /** Quem paga a assinatura que vale para a empresa (ela mesma, se não houver outra). Não é uma conferência: não vai para a trilha. */
  async payerCompanyId(input: LicenseValidationInput): Promise<string> {
    return (await this.resolveGroupLicense(input)).payerCompanyId;
  }

  /** A empresa que cobre as adicionais do grupo (a primeira com assinatura em dia). */
  async coveringCompanyId(input: LicenseValidationInput): Promise<string | undefined> {
    for (const companyId of await this.repository.listSubscribedCompanyIds({ tenantId: input.tenantId, companyId: input.companyId })) {
      if ((await this.evaluateLicense({ ...input, companyId })).allowed) return companyId;
    }
    return undefined;
  }

  /** Quando a empresa perdeu o acesso (nunca no futuro). undefined = tem acesso, ou não dá para saber: quem chama recusa. */
  async accessLostAt(input: LicenseValidationInput): Promise<string | undefined> {
    const { license, payerCompanyId } = await this.resolveGroupLicense(input);
    if (license.allowed) return undefined;
    const subscription = await this.repository.getActiveSubscription({ ...input, companyId: payerCompanyId });
    const lostAt = subscription && lossInstant(subscription);
    if (!lostAt || Number.isNaN(Date.parse(lostAt))) return undefined;
    return new Date(Math.min(Date.parse(lostAt), (input.now ?? new Date()).getTime())).toISOString();
  }

  /**
   * A conferência feita em toda gravação (plugins/license-gate.ts). Sempre lê o banco (sem cache: o estorno
   * vale no pedido seguinte) e só a NEGAÇÃO vai para a trilha.
   */
  async evaluateWriteAccess(input: { tenantId: string; companyId?: string | undefined }): Promise<LicenseValidationResult> {
    const { license } = await this.resolveGroupLicense(input);
    if (!license.allowed) await this.recordValidation({ tenantId: input.tenantId, companyId: input.companyId ?? 'sem-empresa' }, license);
    return license;
  }

  /**
   * Para as rotinas que geram sozinhas (billing/generation-gate): tem acesso agora e, se já dá para saber, quando ele termina
   * (tolerância, teste grátis ou cancelamento marcado). `waitingUntil`: não tem acesso, mas o período acabou há pouco e o pagamento
   * ainda pode estar a caminho. Não vai para a trilha: roda a cada hora.
   */
  async generationAccess(input: { tenantId: string; companyId: string; now: Date }): Promise<{ allowed: boolean; endsAt?: string; waitingUntil?: string }> {
    const { license, payerCompanyId } = await this.resolveGroupLicense(input);
    const subscription = await this.repository.getActiveSubscription({ ...input, companyId: payerCompanyId });
    if (!license.allowed) {
      const ended = license.reasonCode === 'BILLING_LICENSE_TRIAL_EXPIRED' ? subscription?.trialEndsAt
        : license.reasonCode === 'BILLING_LICENSE_EXPIRED' && subscription?.status === 'active' && !subscription.cancelAtPeriodEnd ? subscription.currentPeriodEnd : undefined;
      const until = ended ? Date.parse(ended) + PAYMENT_NOTICE_WAIT_MS : 0;
      return { allowed: false, ...(until > input.now.getTime() ? { waitingUntil: new Date(until).toISOString() } : {}) };
    }
    const paidTime = subscription && hasPaidTime(subscription, input.now) && (subscription.status !== 'active' || subscription.cancelAtPeriodEnd);
    const endsAt = paidTime ? subscription.paidUntil : license.status === 'grace_period' ? subscription?.gracePeriodEndsAt
      : license.status === 'trialing' ? subscription?.trialEndsAt
        : subscription?.cancelAtPeriodEnd ? subscription.currentPeriodEnd : undefined;
    return { allowed: true, ...(endsAt ? { endsAt } : {}) };
  }

  private async resolveGroupLicense(input: { tenantId: string; companyId?: string | undefined; now?: Date }): Promise<{ license: LicenseValidationResult; payerCompanyId: string }> {
    const now = input.now ? { now: input.now } : {};
    const own = input.companyId
      ? await this.evaluateLicense({ tenantId: input.tenantId, companyId: input.companyId, ...now })
      : denied('suspended', 'BILLING_LICENSE_NOT_FOUND');
    let resolved = { license: own, payerCompanyId: input.companyId ?? '-' };
    if (own.allowed || own.reasonCode !== 'BILLING_LICENSE_NOT_FOUND') return resolved;
    for (const companyId of await this.repository.listSubscribedCompanyIds({ tenantId: input.tenantId, companyId: input.companyId ?? '-' })) {
      resolved = { license: await this.evaluateLicense({ tenantId: input.tenantId, companyId, ...now }), payerCompanyId: companyId };
      if (resolved.license.allowed) break;
    }
    return resolved;
  }

  private async evaluateLicense(input: LicenseValidationInput): Promise<LicenseValidationResult> {
    const now = input.now ?? new Date();
    const subscription = await this.repository.getActiveSubscription(input);

    if (!subscription) return denied('suspended', 'BILLING_LICENSE_NOT_FOUND');

    const plan = await this.repository.getPlanById(subscription.planId);
    const planCode = plan?.code;
    const periodExpired = subscription.currentPeriodEnd && now > new Date(subscription.currentPeriodEnd);

    let result: LicenseValidationResult;

    if (hasPaidTime(subscription, now)) {
      result = allowed('active', 'BILLING_LICENSE_ACTIVE', { ...subscription, currentPeriodEnd: subscription.paidUntil! }, planCode);
    } else if (subscription.paymentReversedAt && subscription.status !== 'canceled') {
      // O dinheiro voltou para o cliente. O status da Stripe segue 'active'; o acesso, não.
      result = denied('suspended', 'BILLING_LICENSE_PAYMENT_REVERSED', subscription, planCode);
    } else if (subscription.status === 'canceled') {
      result = denied('canceled', 'BILLING_LICENSE_CANCELED', subscription, planCode);
    } else if (subscription.status === 'paused') {
      result = denied('suspended', 'BILLING_LICENSE_SUSPENDED', subscription, planCode);
    } else if (subscription.status === 'trialing') {
      // D19 e F0-D6c: o teste só vale com fim conhecido e no prazo. Vencido sem
      // o cancelamento da Stripe chegar não vira plano grátis eterno; sem
      // trialEndsAt não há prazo para conferir, então nega.
      if (!subscription.trialEndsAt) {
        result = denied('suspended', 'BILLING_LICENSE_TRIAL_UNKNOWN', subscription, planCode);
      } else if (now <= new Date(subscription.trialEndsAt)) {
        result = allowed('trialing', 'BILLING_LICENSE_TRIAL_ACTIVE', subscription, planCode);
      } else {
        result = denied('expired', 'BILLING_LICENSE_TRIAL_EXPIRED', subscription, planCode);
      }
    } else if (subscription.status === 'active') {
      // F0-D6c/D6d: 'active' só com período pago conhecido, com ou sem teste.
      // Sem currentPeriodEnd não há prazo para conferir: um cancelamento perdido
      // viraria acesso sem fim. A assinatura real da Stripe sempre traz período.
      if (periodExpired) {
        result = denied('expired', 'BILLING_LICENSE_EXPIRED', subscription, planCode);
      } else if (!subscription.currentPeriodEnd) {
        result = denied('expired', 'BILLING_LICENSE_PERIOD_UNKNOWN', subscription, planCode);
      } else {
        result = allowed('active', 'BILLING_LICENSE_ACTIVE', subscription, planCode);
      }
    } else if (
      (subscription.status === 'past_due' || subscription.status === 'unpaid')
      && subscription.gracePeriodEndsAt
      && now <= new Date(subscription.gracePeriodEndsAt)
    ) {
      result = allowed('grace_period', 'BILLING_LICENSE_GRACE_PERIOD', subscription, planCode);
    } else if (subscription.status === 'past_due' || subscription.status === 'unpaid') {
      result = denied('past_due', 'BILLING_LICENSE_PAST_DUE', subscription, planCode);
    } else if (periodExpired) {
      result = denied('expired', 'BILLING_LICENSE_EXPIRED', subscription, planCode);
    } else {
      result = denied('suspended', 'BILLING_LICENSE_SUSPENDED', subscription, planCode);
    }

    return result;
  }

  private async recordValidation(
    input: LicenseValidationInput,
    result: LicenseValidationResult,
  ): Promise<void> {
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: input.tenantId,
      companyId: input.companyId,
      eventType: result.allowed ? 'license_validated' : 'license_denied',
      status: result.allowed ? 'processed' : 'failed',
      reasonCode: result.reasonCode,
      metadata: {
        licenseStatus: result.status,
        ...(result.planCode ? { planCode: result.planCode } : {}),
      },
      createdAt: new Date().toISOString(),
    });
  }
}

/** O instante em que esta assinatura, já sem acesso, deixou de dar acesso. O tempo pago que acabou depois da situação dela é que vale. */
function lossInstant(subscription: BillingSubscription): string | undefined {
  const lost = statusLossInstant(subscription);
  return subscription.paidUntil && lost && Date.parse(subscription.paidUntil) > Date.parse(lost) ? subscription.paidUntil : lost;
}

function statusLossInstant(subscription: BillingSubscription): string | undefined {
  if (subscription.paymentReversedAt && subscription.status !== 'canceled') return subscription.paymentReversedAt;
  if (subscription.status === 'canceled') {
    // Cancelamento marcado para o fim do período: `canceledAt` é o dia do pedido, e o acesso seguiu até o fim.
    const ends = subscription.cancelAtPeriodEnd
      ? [subscription.currentPeriodEnd, subscription.lastStripeEventAt]
      : [subscription.canceledAt ?? subscription.lastStripeEventAt];
    return ends.filter((value): value is string => Boolean(value)).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  }
  if (subscription.status === 'trialing') return subscription.trialEndsAt;
  if (subscription.status === 'active') return subscription.currentPeriodEnd;
  if (subscription.status === 'past_due' || subscription.status === 'unpaid') return subscription.gracePeriodEndsAt ?? subscription.lastStripeEventAt;
  return subscription.lastStripeEventAt;
}

function allowed(
  status: LicenseStatus,
  reasonCode: string,
  subscription: BillingSubscription,
  planCode?: LicenseValidationResult['planCode'],
): LicenseValidationResult {
  return {
    allowed: true,
    status,
    reasonCode,
    ...(planCode ? { planCode } : {}),
    ...(subscription.currentPeriodEnd ? { expiresAt: subscription.currentPeriodEnd } : {}),
    ...(subscription.gracePeriodEndsAt ? { gracePeriodEndsAt: subscription.gracePeriodEndsAt } : {}),
  };
}

function denied(
  status: LicenseStatus,
  reasonCode: string,
  subscription?: BillingSubscription,
  planCode?: LicenseValidationResult['planCode'],
): LicenseValidationResult {
  return {
    allowed: false,
    status,
    reasonCode,
    ...(planCode ? { planCode } : {}),
    ...(subscription?.currentPeriodEnd ? { expiresAt: subscription.currentPeriodEnd } : {}),
    ...(subscription?.gracePeriodEndsAt ? { gracePeriodEndsAt: subscription.gracePeriodEndsAt } : {}),
  };
}
