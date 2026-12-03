/**
 * F3-E4: link de cartão em até 12x (Stripe Checkout na conta conectada da empresa) — adaptador e fábrica.
 * A escolha vem do ambiente (PAYMENT_CARD_PROVIDER, validado em config/env.ts pela junção):
 *   stripe    → API do Stripe (https://api.stripe.com), chave da plataforma STRIPE_SECRET_KEY;
 *   simulador → scripts/simuladores/stripe-checkout-simulador.ts (STRIPE_CARD_SIMULATOR_URL, só loopback,
 *               nunca em produção);
 *   none      → sem provedor: `null` (o roteador de E1 responde 503 PAYMENT_PROVIDER_NOT_CONFIGURED).
 * A conta conectada é POR EMPRESA (vem da conexão `stripe` da empresa, resolvida por E1); o segredo do
 * webhook é o do endpoint de Connect que já existe (STRIPE_CONNECT_WEBHOOK_SECRET).
 */
import {
  StripeCardLinkAdapter,
  type StripeCardLinkAdapterOptions,
} from './stripe-card.adapter.js';

export {
  STRIPE_API_BASE_URL,
  STRIPE_BRL_MINIMUM_CENTS,
  STRIPE_CARD_MAX_INSTALLMENTS,
  STRIPE_CARD_TIMEOUT_MS,
  StripeCardLinkAdapter,
  type StripeCardLinkAdapterOptions,
  type StripeCardMode,
} from './stripe-card.adapter.js';

export type PaymentCardProviderSetting = 'none' | 'simulador' | 'stripe';

export interface StripeCardEnv {
  PAYMENT_CARD_PROVIDER?: PaymentCardProviderSetting | undefined;
  STRIPE_SECRET_KEY?: string | undefined;
  STRIPE_CONNECT_WEBHOOK_SECRET?: string | undefined;
  STRIPE_CARD_SIMULATOR_URL?: string | undefined;
  APP_PUBLIC_URL: string;
}

/**
 * Monta o adaptador da empresa. `connectedAccountId` ausente (empresa sem conta Stripe conectada) ainda
 * devolve o adaptador: ele responde `PAYMENT_PROVIDER_NOT_CONFIGURED` e saúde "nao_configurado".
 */
export function createStripeCardLinkAdapter(
  env: StripeCardEnv,
  company: { connectedAccountId: string | undefined; chargePublicUrl?: string },
  overrides: Pick<Partial<StripeCardLinkAdapterOptions>, 'fetch' | 'timeoutMs' | 'now'> = {},
): StripeCardLinkAdapter | null {
  const setting = env.PAYMENT_CARD_PROVIDER ?? 'none';
  if (setting === 'none') return null;
  if (setting === 'simulador' && !env.STRIPE_CARD_SIMULATOR_URL) return null;
  const returnUrl = company.chargePublicUrl ?? `${env.APP_PUBLIC_URL.replace(/\/+$/u, '')}/cobranca`;
  return new StripeCardLinkAdapter({
    mode: setting,
    baseUrl: setting === 'simulador' ? env.STRIPE_CARD_SIMULATOR_URL : undefined,
    secretKey: env.STRIPE_SECRET_KEY,
    connectedAccountId: company.connectedAccountId,
    webhookSecret: env.STRIPE_CONNECT_WEBHOOK_SECRET,
    successUrl: `${returnUrl}?cartao=pago`,
    cancelUrl: `${returnUrl}?cartao=voltou`,
    ...overrides,
  });
}
