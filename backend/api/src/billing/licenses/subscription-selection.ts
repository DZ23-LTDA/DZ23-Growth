import type { BillingSubscription } from '../billing.types.js';

/**
 * F0-G (B4 da revisão focada): qual assinatura da empresa vale para a licença.
 *
 * Antes valia sempre a MAIS RECENTE, qualquer que fosse o status: um checkout novo ainda
 * `incomplete` escondia uma assinatura `active` mais antiga e negava acesso a quem já tinha
 * pagado. Agora vale, entre as que concedem acesso AGORA, a mais recente; se nenhuma concede,
 * a mais recente (para a negação dizer o motivo certo: cancelada, vencida, em atraso).
 *
 * `subscriptionGrantsAccess` repete só os ramos que LIBERAM em LicenseService.validateLicense;
 * subscription-selection-b4.test.ts confere os dois juntos para não divergirem.
 * Assinatura apagada (deletedAt) sai uma vez só, em selectLicenseSubscription (F0-G2).
 */
export function subscriptionGrantsAccess(subscription: BillingSubscription, now: Date): boolean {
  // O dinheiro voltou (estorno total ou contestação): a Stripe pode seguir dizendo 'active'.
  if (subscription.paymentReversedAt) return false;
  const notAfter = (value: string | undefined) => value !== undefined && now <= new Date(value);
  switch (subscription.status) {
    case 'active':
      return notAfter(subscription.currentPeriodEnd);
    case 'trialing':
      return notAfter(subscription.trialEndsAt);
    case 'past_due':
    case 'unpaid':
      return notAfter(subscription.gracePeriodEndsAt);
    default:
      return false;
  }
}

export function selectLicenseSubscription(
  subscriptions: readonly BillingSubscription[],
  now: Date = new Date(),
): BillingSubscription | undefined {
  const live = subscriptions.filter((subscription) => !subscription.deletedAt);
  const newestFirst = [...live].sort((left, right) => compareCreatedDesc(left, right));
  return newestFirst.find((subscription) => subscriptionGrantsAccess(subscription, now)) ?? newestFirst[0];
}

function compareCreatedDesc(left: BillingSubscription, right: BillingSubscription): number {
  return new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime();
}
