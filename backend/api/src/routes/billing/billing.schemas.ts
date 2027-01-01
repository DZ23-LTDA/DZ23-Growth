import { z } from 'zod';

import { normalizeBillingCycle } from '../../../../shared/src/billing-cycle.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../../../../shared/src/legal-versions.js';

export const billingPlanCodeSchema = z.enum(['starter', 'professional', 'business', 'enterprise']);
export const billingIntervalSchema = z.enum(['monthly', 'sixMonth', 'yearly']);
// Cobrança só pelo Stripe (D10).
export const checkoutProviderSchema = z.enum(['stripe']);

export const createCheckoutSessionSchema = z.object({
  tenantId: z.string().trim().min(1),
  companyId: z.string().trim().min(1),
  planCode: billingPlanCodeSchema,
  interval: billingIntervalSchema,
  successUrl: z.string().url(),
  cancelUrl: z.string().url(),
  provider: checkoutProviderSchema.optional(),
}).strict();

export const createPublicCheckoutSessionSchema = z.object({
  ownerEmail: z.string().trim().email(),
  ownerName: z.string().trim().min(2).max(120),
  companyName: z.string().trim().min(2).max(160),
  phone: z.string().trim().min(6).max(32).optional(),
  planCode: billingPlanCodeSchema,
  interval: billingIntervalSchema,
  successUrl: z.string().url(),
  cancelUrl: z.string().url(),
  consents: z.object({
    termsVersion: z.literal(LEGAL_DOCUMENT_VERSIONS.terms),
    privacyVersion: z.literal(LEGAL_DOCUMENT_VERSIONS.privacy),
    acceptedAt: z.string().datetime(),
  }).strict(),
  provider: checkoutProviderSchema.optional(),
  // Teste grátis só com CNPJ ou CPF e o código recebido no e-mail; `trial: false` = contratar já, sem teste.
  trial: z.boolean().optional(),
  document: z.string().trim().min(11).max(20).optional(),
  trialVerification: z.object({ id: z.string().uuid(), code: z.string().regex(/^\d{6}$/u) }).strict().optional(),
}).strict();

export const trialVerificationSchema = z.object({
  ownerEmail: z.string().trim().email().max(254),
  document: z.string().trim().min(11).max(20),
}).strict();

export const createPortalSessionSchema = z.object({
  tenantId: z.string().trim().min(1),
  companyId: z.string().trim().min(1),
  returnUrl: z.string().url(),
}).strict();

const planChangeScope = { tenantId: z.string().trim().min(1), companyId: z.string().trim().min(1) };
export const planChangePreviewSchema = z.object({ ...planChangeScope, planCode: billingPlanCodeSchema, interval: billingIntervalSchema }).strict();
/** Confirma o valor que a prévia mostrou: centavos cobrados agora e o instante do cálculo. */
export const changePlanSchema = planChangePreviewSchema.extend({
  amountNowCents: z.number().int().min(0),
  prorationDate: z.number().int().positive().optional(),
}).strict();
export const planChangeUndoSchema = z.object(planChangeScope).strict();

export const reconcilePaymentSchema = z.object({
  tenantId: z.string().trim().min(1),
  companyId: z.string().trim().min(1),
}).strict();

export const subscriptionActionSchema = z.object({
  tenantId: z.string().trim().min(1),
  companyId: z.string().trim().min(1),
  subscriptionId: z.string().trim().min(1),
}).strict();

export const cancelSubscriptionSchema = subscriptionActionSchema.extend({
  cancelAtPeriodEnd: z.boolean().default(true),
}).strict();

export class BillingCycleInvalidError extends Error {
  readonly code = 'BILLING_CYCLE_INVALID';
  readonly statusCode = 400;
  constructor() {
    super('Ciclo de cobrança inválido: escolha mensal, semestral ou anual.');
    this.name = 'BillingCycleInvalidError';
  }
}

/**
 * Normaliza o corpo de criação de checkout antes do schema estrito (A02).
 *
 * Aceita o formato `{ plan, cycle }` e o legado `{ planCode, interval }`. O
 * ciclo passa por `normalizeBillingCycle` (apelidos como `annual`, `anual`,
 * `semestral`, `6m`); se não for reconhecido — inclusive vazio ou ausente — o
 * pedido é recusado com 400 BILLING_CYCLE_INVALID, nunca convertido em mensal.
 */
export function normalizeCheckoutBody(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const { plan, cycle, ...rest } = raw as Record<string, unknown>;
  const planCode = rest.planCode ?? plan;
  const rawCycle = rest.interval ?? cycle;
  const interval = normalizeBillingCycle(typeof rawCycle === 'string' ? rawCycle : null);
  if (!interval) throw new BillingCycleInvalidError();
  return { ...rest, ...(planCode === undefined ? {} : { planCode }), interval };
}

export class ConsentRequiredError extends Error {
  readonly code = 'CONSENT_REQUIRED';
  readonly statusCode = 400;
  constructor() {
    super('Aceite os Termos de Uso e a Política de Privacidade atuais para continuar.');
    this.name = 'ConsentRequiredError';
  }
}

/** Tolerância para relógio do navegador adiantado. */
const CONSENT_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** D6b: o aceite vale se foi dado nas últimas 24 h — não se antedata o aceite. */
const CONSENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Exige o aceite explícito no corpo do checkout público (A03).
 *
 * O servidor deixava de fabricar o aceite: sem `consents` com as versões em
 * vigor dos Termos e da Privacidade e o momento do aceite, o pedido é recusado
 * com 400 CONSENT_REQUIRED — antes de qualquer outra validação do corpo.
 */
export function requireCheckoutConsent(raw: unknown): void {
  const consents = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).consents : undefined;
  if (!consents || typeof consents !== 'object' || Array.isArray(consents)) throw new ConsentRequiredError();
  const { termsVersion, privacyVersion, acceptedAt } = consents as Record<string, unknown>;
  if (termsVersion !== LEGAL_DOCUMENT_VERSIONS.terms || privacyVersion !== LEGAL_DOCUMENT_VERSIONS.privacy) {
    throw new ConsentRequiredError();
  }
  if (typeof acceptedAt !== 'string' || !z.string().datetime().safeParse(acceptedAt).success) {
    throw new ConsentRequiredError();
  }
  const acceptedAtMs = Date.parse(acceptedAt);
  if (acceptedAtMs > Date.now() + CONSENT_CLOCK_SKEW_MS) throw new ConsentRequiredError();
  if (acceptedAtMs < Date.now() - CONSENT_MAX_AGE_MS) throw new ConsentRequiredError();
}

export type CreateCheckoutSessionBody = z.infer<typeof createCheckoutSessionSchema>;
export type CreatePublicCheckoutSessionBody = z.infer<typeof createPublicCheckoutSessionSchema>;
export type CreatePortalSessionBody = z.infer<typeof createPortalSessionSchema>;
export type ChangePlanBody = z.infer<typeof changePlanSchema>;
export type CancelSubscriptionBody = z.infer<typeof cancelSubscriptionSchema>;
export type SubscriptionActionBody = z.infer<typeof subscriptionActionSchema>;
