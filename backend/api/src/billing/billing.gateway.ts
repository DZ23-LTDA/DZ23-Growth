import type {
  CheckoutSessionInput,
  CheckoutSessionResult,
  PortalSessionInput,
  PortalSessionResult,
  PublicCheckoutSessionInput,
  PublicCheckoutSessionResult,
  SubscriptionStatus,
} from './billing.types.js';
import type { PaymentMovement } from './payment-movements.js';
import type { ProviderPlanChange } from './stripe-plan-change.js';
import type { StripeSubscriptionSnapshot } from './stripe-subscription-snapshot.js';

/** `previousPeriodEnd`: só quando o pagamento é a diferença de uma troca de plano; até quando ia o que já estava pago antes dela. */
export type ResolvedPaymentSubscription = { stripeSubscriptionId: string; invoiceId: string; periodEnd?: string; previousPeriodEnd?: string };

/** ended: já encerrada no provedor. Senão, termina no fim do período (endsAt). before: tinha terminado antes deste pedido. */
export type ConfirmedCancellation = { ended: boolean; endsAt?: string; before?: true };

export type CheckoutEventState = {
  /** O aviso como a Stripe o enviou (JSON). */
  payload: string;
  /** A sessão está completa e paga agora (ou não havia o que pagar: teste grátis). */
  paid: boolean;
  /** O dinheiro deste checkout foi todo devolvido. */
  refunded: boolean;
  stripeSubscriptionId?: string;
  subscriptionStatus?: SubscriptionStatus;
  /** A assinatura ainda vai cobrar: não terminou nem está marcada para terminar. */
  charging: boolean;
};
export type CheckoutSessionState = CheckoutEventState & { status: 'open' | 'complete' | 'expired' };

export interface BillingCheckoutGateway {
  createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult>;
  createPublicCheckoutSession(input: PublicCheckoutSessionInput): Promise<PublicCheckoutSessionResult>;
  createPortalSession(input: PortalSessionInput): Promise<PortalSessionResult>;
  /** Opcional: grava tenant/empresa no metadata da assinatura do provedor (D6b). */
  tagSubscriptionScope?(input: { stripeSubscriptionId: string; tenantId: string; companyId: string }): Promise<void>;
  /** Opcional: status, preço, fim do teste e período atual da assinatura no provedor (F0-D6c). `locked`: lida com a assinatura travada, com prazo curto. */
  retrieveSubscriptionSnapshot?(stripeSubscriptionId: string, options?: { locked?: boolean }): Promise<StripeSubscriptionSnapshot>;
  /** Opcional: de qual assinatura e fatura é este pagamento; undefined = não é de assinatura. */
  resolvePaymentSubscription?(payment: { paymentIntentId?: string; chargeId?: string }): Promise<ResolvedPaymentSubscription | undefined>;
  /** Opcional: um aviso já enviado, pelo código; undefined = o provedor não o tem mais. */
  retrieveEvent?(stripeEventId: string): Promise<unknown>;
  /** Opcional: a assinatura não cobra o próximo ciclo (cancela no fim do período pago; dá para desfazer até lá). Pode repetir. */
  stopSubscriptionRenewal?(stripeSubscriptionId: string): Promise<void>;
  /** Opcional: volta a renovar, só se foi o servidor que parou (stopSubscriptionRenewal). true = desfez. Pode repetir. */
  resumeSubscriptionRenewal?(stripeSubscriptionId: string): Promise<boolean>;
  /** O portal do provedor deixa trocar de plano? O certo é não deixar: a troca é feita aqui. */
  portalAllowsPlanChange?(): Promise<boolean>;
  /** Devoluções e contestações que o provedor mostra e que não estão em `known`, no formato do aviso que se perdeu. */
  listMissingReversals?(stripeSubscriptionIds: readonly string[], known: readonly PaymentMovement[]): Promise<string[]>;
  /** Opcional: cancelamento pedido pelo cliente. Só devolve o que o provedor confirmou; pode repetir. */
  cancelSubscription?(stripeSubscriptionId: string, options: { atPeriodEnd: boolean }): Promise<ConfirmedCancellation>;
  /**
   * Opcional: relê um aviso de checkout e a situação atual dele. A Stripe guarda o aviso por 30 dias; depois, com o id da sessão, ele é refeito
   * da própria sessão. undefined: ela não tem mais nenhum dos dois.
   */
  retrieveCheckoutEvent?(stripeEventId: string, checkoutSessionId?: string): Promise<CheckoutEventState | undefined>;
  /** Opcional: situação atual de uma sessão de checkout; `payload` é o aviso refeito, com o id dado. undefined: a sessão não existe. */
  retrieveCheckoutSession?(checkoutSessionId: string, stripeEventId: string): Promise<CheckoutSessionState | undefined>;
  /** Opcional: encerra uma sessão aberta, que não pode mais ser paga. Só a aberta aceita. */
  expireCheckoutSession?(checkoutSessionId: string): Promise<void>;
  /**
   * Opcional: desfaz o pagamento de uma sessão que não valia mais. Cancela a assinatura na hora e devolve tudo o que ela cobrou. Só volta quando o
   * provedor confirmou os dois; pode repetir.
   */
  undoCheckout?(checkout: { checkoutSessionId: string; stripeSubscriptionId: string }): Promise<void>;
  /** Opcional: troca de plano na mesma assinatura. As chamadas de cada conversa dividem um prazo só. */
  planChange?(): ProviderPlanChange;
}

export class BillingGatewayUnavailableError extends Error {
  readonly code = 'BILLING_GATEWAY_UNAVAILABLE';
  readonly statusCode = 503;

  constructor(message = 'O pagamento está fora do ar no momento. Nada foi cobrado; tente de novo em instantes.') {
    super(message);
    this.name = 'BillingGatewayUnavailableError';
  }
}

export class UnconfiguredBillingCheckoutGateway implements BillingCheckoutGateway {
  async createCheckoutSession(): Promise<never> {
    throw new BillingGatewayUnavailableError();
  }

  async createPublicCheckoutSession(): Promise<never> {
    throw new BillingGatewayUnavailableError();
  }

  async createPortalSession(): Promise<never> {
    throw new BillingGatewayUnavailableError();
  }
}
