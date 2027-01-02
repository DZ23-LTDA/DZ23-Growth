import type {
  BillingCustomer,
  BillingEventType,
  BillingPlan,
  BillingSubscription,
  FeatureFlag,
  LicenseValidationInput,
  PlanFeature,
  SubscriptionStatus,
} from '../billing.types.js';
import type { PaymentMovement } from '../payment-movements.js';
import type { PlanIntent } from '../subscriptions/plan-entitlement.js';

export type BillingEventRecord = {
  id: string;
  tenantId: string;
  companyId?: string;
  eventType: BillingEventType;
  status: 'recorded' | 'processed' | 'failed';
  reasonCode?: string;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type OpenedCheckout = { checkoutSessionId: string; createdAt: string };

export type WebhookEventRecord = {
  id: string;
  stripeEventId: string;
  eventType: string;
  status: 'received' | 'processed' | 'failed' | 'duplicate';
  payloadHash: string;
  errorCode?: string;
  processedAt?: string;
  createdAt: string;
  /** Checkout: a sessão, que a Stripe continua mostrando depois que o aviso some. */
  checkoutSessionId?: string;
  /** Pagamento sem acesso encerrado pela administração master, com motivo. */
  resolution?: PaymentClosure;
};
export type PaymentClosure = 'refunded' | 'closed';
/** Quem liberou ou encerrou um pagamento sem acesso. Vale também sem empresa, e é gravada na transação do efeito. */
export type PaymentReleaseTrail = BillingEventRecord & { eventType: 'payment_release_started' | 'payment_release_requested' };
export type ClosePaymentInput = { stripeEventId: string; resolution: PaymentClosure; reason: string; actorId: string; trail: PaymentReleaseTrail };

/**
 * Consumo de cota num contador de uso (usage_counters), por empresa e período.
 * Atômico: soma `amount` só se o total não passar de `limit` (-1 = sem limite).
 */
export type UsageConsumptionInput = {
  tenantId: string;
  companyId: string;
  featureKey: string;
  periodStart: string;
  periodEnd: string;
  amount: number;
  limit: number;
};

export type GroupUsageInput = {
  tenantId: string;
  companyId: string;
  payerCompanyId: string;
  kind: 'users' | 'whatsappNumbers';
  exemptRoles: readonly string[];
};

export type UsageConsumptionResult = { allowed: boolean; quantity: number };

/** Contador de uso de um período (sem `amount`/`limit`): leitura e devolução. */
export type UsageCounterKey = Omit<UsageConsumptionInput, 'amount' | 'limit'>;

/**
 * Reserva de armazenamento por arquivo (F0-D6c): uma linha por recurso
 * (`asset:<id>`, `document:<sessão>`), única por empresa. Conta enquanto
 * 'reserved' e não vencida, ou 'confirmed'. O uso nunca fica negativo.
 */
export type StorageReservationKey = { tenantId: string; companyId: string; resourceKey: string; now: Date };
export type StorageReservationInput = StorageReservationKey & { kib: number; limitKib: number };
export type StorageReservationResult = { allowed: boolean; usedKib: number };
/**
 * F0-D6g: resultado da confirmação. `skipped` = a guarda `onlyIf` barrou (o recurso não está
 * mais pronto): nada foi confirmado e não é limite atingido.
 */
export type StorageConfirmResult = StorageReservationResult & { skipped?: true };
/**
 * F0-D6f: confirmação com guarda. `onlyIf` roda dentro da trava de armazenamento da empresa,
 * logo antes de confirmar; se responder false (o recurso foi excluído), nada é confirmado.
 * Simétrica ao `unless` da devolução: a reconfirmação de recurso pronto não ressuscita
 * a reserva de um arquivo que uma exclusão concorrente já devolveu.
 */
export type StorageConfirmInput = StorageReservationInput & { onlyIf?: () => Promise<boolean> };
/**
 * F0-D6e: devolução com guarda. `unless` roda dentro da trava de armazenamento da empresa,
 * logo antes de devolver; se responder true (o recurso ficou pronto), nada é devolvido.
 */
export type StorageReleaseInput = StorageReservationKey & { unless?: () => Promise<boolean> };
/**
 * F0-D6e: assinatura Stripe cuja leitura e gravação pelo webhook ficam sob trava.
 * F0-D6f: tenant e empresa são opcionais — o deleted de assinatura ainda desconhecida e o
 * provisionamento (que cria o tenant) pegam a mesma trava só pelo id Stripe.
 */
export type SubscriptionLockKey = { tenantId?: string; companyId?: string; stripeSubscriptionId: string };
/**
 * F0-D6f: marcador de assinatura encerrada na Stripe antes de existir localmente (o deleted
 * chegou antes de o provisionamento gravar). Quem cria a assinatura local respeita o marcador.
 * F0-D6g: o marcador guarda o último status conhecido também quando ele restringe o acesso
 * (past_due, unpaid, paused, incomplete); um evento mais novo atualiza o marcador (inclusive
 * para active/trialing, mas só se o marcador já existe); encerrado não sai mais.
 */
export type SubscriptionTombstone = {
  stripeSubscriptionId: string;
  status: SubscriptionStatus;
  stripeEventId: string;
  stripeEventCreatedAt?: string;
  createdAt: string;
};
/**
 * F0-D6f: reserva atômica do evento Stripe. Só quem reserva processa; a reserva de quem caiu
 * vence em `staleAfterSeconds` e a de quem falhou (503) é liberada na hora.
 */
export type WebhookEventClaimInput = {
  stripeEventId: string;
  checkoutSessionId?: string;
  eventType: string;
  payloadHash: string;
  now: Date;
  staleAfterSeconds: number;
  /** Só a administração master, ao liberar de novo: reserva também o evento que falhou. */
  retryFailed?: boolean;
  /** Gravada junto com a reserva. */
  trail?: PaymentReleaseTrail;
};
/** F0-D6g: quem reserva recebe um `token` (claim_token); concluir e liberar conferem o token. */
export type WebhookEventClaim = { claimed: true; token: string } | { claimed: false; existing?: WebhookEventRecord };
/** F0-D6g: conclusão da reserva (processed/failed) só se o token ainda é o da reserva atual. 'received' com errorCode: pendente, o reenvio processa de novo. */
export type WebhookEventCompletion = {
  token: string;
  record: WebhookEventRecord & { status: 'received' | 'processed' | 'failed' };
  /** Gravada junto com a conclusão. */
  trail?: PaymentReleaseTrail;
};
export type SubscriptionStatusUpdate = {
  tenantId: string;
  companyId: string;
  subscriptionId: string;
  status: SubscriptionStatus;
  /** Ausente: fica como está. */
  cancelAtPeriodEnd?: boolean;
  /** A pessoa encerrou na hora: o tempo pago que faltava foi dispensado. */
  waivePaidTime?: boolean;
};

/**
 * F0-D6g: o id Stripe da assinatura já pertence a outra assinatura local (de outra empresa).
 * Não é falha temporária: 409 com código próprio (a Stripe não deve reenviar para sempre).
 */
export const BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT = 'BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT';

export class BillingSubscriptionStripeIdConflictError extends Error {
  readonly code = BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT;
  readonly statusCode = 409;

  constructor() {
    super('Esta assinatura da Stripe já está ligada a outra assinatura.');
    this.name = 'BillingSubscriptionStripeIdConflictError';
  }
}

export interface BillingRepository {
  getPlanById(planId: string): Promise<BillingPlan | undefined>;
  getPlanByCode(code: string): Promise<BillingPlan | undefined>;
  listPlans(): Promise<BillingPlan[]>;
  upsertPlan(plan: BillingPlan): Promise<BillingPlan>;
  listPlanFeatures(planId: string): Promise<PlanFeature[]>;
  upsertPlanFeature(feature: PlanFeature): Promise<PlanFeature>;
  getCustomerByCompany(tenantId: string, companyId: string): Promise<BillingCustomer | undefined>;
  saveCustomer(customer: BillingCustomer): Promise<BillingCustomer>;
  getActiveSubscription(input: LicenseValidationInput): Promise<BillingSubscription | undefined>;
  getSubscriptionByStripeId(stripeSubscriptionId: string): Promise<BillingSubscription | undefined>;
  /** Todas as assinaturas da empresa, também as encerradas, da mais nova para a mais antiga. */
  listSubscriptions(input: { tenantId: string; companyId: string }): Promise<BillingSubscription[]>;
  /** F0-D6f: assinatura local pelo id, no escopo da empresa. */
  getSubscriptionById(input: { tenantId: string; companyId: string; subscriptionId: string }): Promise<BillingSubscription | undefined>;
  /**
   * F0-D6f/D6g: grava o marcador. Encerrado não sai mais; um status mais novo (event.created)
   * substitui o anterior; active/trialing só atualizam marcador que já existe.
   */
  recordSubscriptionTombstone(tombstone: SubscriptionTombstone): Promise<void>;
  getSubscriptionTombstone(stripeSubscriptionId: string): Promise<SubscriptionTombstone | undefined>;
  /** Guarda o fato mais recente de uma fatura, cobrança ou contestação (regra em payment-movements.ts). Atômico. */
  recordPaymentMovement(movement: PaymentMovement): Promise<void>;
  listPaymentMovements(stripeSubscriptionId: string): Promise<PaymentMovement[]>;
  /** O que a pessoa pediu para o plano dela (plan-entitlement.ts). Quem grava segura a trava da assinatura. */
  getPlanIntent(stripeSubscriptionId: string): Promise<PlanIntent | undefined>;
  savePlanIntent(intent: PlanIntent): Promise<void>;
  /** A rotina conferiu esta empresa agora, com ou sem sucesso: ela vai para o fim da fila. */
  markPaymentChecked(input: { tenantId: string; companyId: string; confirmed?: boolean }): Promise<void>;
  /** Empresas do mesmo grupo (inquilino) que têm assinatura própria; a empresa adicional sem assinatura usa a delas. */
  listSubscribedCompanyIds(input: { tenantId: string; companyId: string }): Promise<string[]>;
  /** Vagas que as outras empresas cobertas pela mesma assinatura (`payerCompanyId`) já ocupam, além das da empresa do escopo. */
  groupUsage(input: GroupUsageInput): Promise<number>;
  saveSubscription(subscription: BillingSubscription): Promise<BillingSubscription>;
  updateSubscriptionStatus(input: SubscriptionStatusUpdate): Promise<BillingSubscription | undefined>;
  enableFeature(flag: FeatureFlag): Promise<FeatureFlag>;
  disableFeature(tenantId: string, companyId: string | undefined, featureKey: string): Promise<FeatureFlag | undefined>;
  hasFeature(tenantId: string, companyId: string | undefined, featureKey: string): Promise<boolean>;
  listFeatures(tenantId: string, companyId?: string): Promise<FeatureFlag[]>;
  recordBillingEvent(event: BillingEventRecord): Promise<BillingEventRecord>;
  /** Trilha de um pedido de liberar que não mudou nada (recusado ou interrompido). */
  recordPaymentRelease(trail: PaymentReleaseTrail): Promise<void>;
  getCheckoutEvent(checkoutSessionId: string): Promise<BillingEventRecord | undefined>;
  getLatestCheckoutEvent(tenantId: string, companyId: string): Promise<BillingEventRecord | undefined>;
  /** O último checkout aberto pelo site com este e-mail, antes de existir empresa. */
  getLatestPublicCheckout(ownerEmail: string): Promise<OpenedCheckout | undefined>;
  /**
   * Grava a sessão de checkout como a vigente da empresa (ou do e-mail, no site), só se a vigente ainda for `previous`, a lida no começo do
   * pedido. false = outro pedido gravou antes, e nada mudou. Quem decide é o banco: vale mesmo para quem perdeu a trava no meio.
   */
  recordCurrentCheckout(event: BillingEventRecord, previous: string | undefined): Promise<boolean>;
  getWebhookEvent(stripeEventId: string): Promise<WebhookEventRecord | undefined>;
  recordWebhookEvent(event: WebhookEventRecord): Promise<WebhookEventRecord>;
  claimWebhookEvent(input: WebhookEventClaimInput): Promise<WebhookEventClaim>;
  /**
   * F0-D6g: conclui a reserva (grava processed/failed e limpa a reserva) só se ela ainda é deste
   * processo (token). false = a reserva venceu e outro processo a retomou: não concluir de novo.
   */
  completeWebhookEvent(input: WebhookEventCompletion): Promise<boolean>;
  /** Libera a reserva (deste token) de um evento ainda não concluído (falha que a Stripe vai reenviar). */
  releaseWebhookEventClaim(stripeEventId: string, token: string): Promise<void>;
  /** Registra o desfecho de um checkout pago sem acesso (e dos avisos repetidos da mesma sessão). false: já tinha desfecho ou já foi liberado. */
  closeUnreleasedPayment(input: ClosePaymentInput): Promise<boolean>;
  consumeUsage(input: UsageConsumptionInput): Promise<UsageConsumptionResult>;
  /** Devolve `amount` ao contador; nunca abaixo de zero. */
  releaseUsage(input: UsageCounterKey & { amount: number }): Promise<{ quantity: number }>;
  readUsage(input: UsageCounterKey): Promise<number>;
  /** Reserva (ou renova a validade de) um arquivo; recusa acima de `limitKib` (-1 = sem limite). */
  reserveStorage(input: StorageReservationInput & { expiresAt: Date }): Promise<StorageReservationResult>;
  /** Confirma o arquivo; se a reserva venceu ou foi devolvida, reocupa só se couber. */
  confirmStorage(input: StorageConfirmInput): Promise<StorageConfirmResult>;
  /** Devolve os bytes do arquivo (idempotente). */
  releaseStorage(input: StorageReleaseInput): Promise<{ usedKib: number }>;
  storageUsage(input: { tenantId: string; companyId: string; now: Date }): Promise<number>;
  /**
   * Trava por empresa e chave (advisory lock na transação, no Postgres): quem
   * conta e insere um recurso limitado (usuários) faz as duas coisas dentro de
   * `fn`, sem outra requisição da mesma empresa no meio.
   */
  withUsageLock<T>(input: { tenantId: string; companyId: string; lockKey: string }, fn: () => Promise<T>): Promise<T>;
  /**
   * F0-D6e: trava por assinatura Stripe (advisory lock na transação, no Postgres). O
   * webhook relê a assinatura e grava dentro de `fn`: dois eventos da mesma assinatura
   * (deleted + updated antigo) não intercalam leitura e gravação.
   */
  withSubscriptionLock<T>(input: SubscriptionLockKey, fn: () => Promise<T>): Promise<T>;
}
