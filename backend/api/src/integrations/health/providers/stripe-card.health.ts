/**
 * F3-F1: saúde do link de cartão (Stripe Checkout na conta conectada da empresa, E4). Usa o
 * `healthCheck` do adaptador (GET da conta conectada; sem custo). Sem a chave da plataforma ou sem a
 * conta conectada da empresa: não chama a rede.
 */
import { createStripeCardLinkAdapter } from '../../../payments/stripe-card/index.js';

import type { StripeCardLinkAdapter } from '../../../payments/stripe-card/index.js';
import type { ProviderHealth } from '../../provider-health.types.js';
import type { ProviderHealthEntryFactory, ProviderMode } from '../registry.js';

/** Conta e chave falsas do simulador local (não são segredo; só valem em 127.0.0.1). */
const SIMULATOR_ACCOUNT = 'acct_simulador';
const SIMULATOR_KEY = 'sk_test_simulador';

function isRealSecret(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !/placeholder|replace-with/iu.test(value);
}

export const stripeCardHealthEntry: ProviderHealthEntryFactory = (deps) => ({
  id: 'cartao-stripe',
  name: 'Cartão em até 12x (Stripe)',
  group: 'financeiro',
  async mode(scope): Promise<ProviderMode> {
    const setting = deps.env.PAYMENT_CARD_PROVIDER ?? 'none';
    if (setting === 'none') return 'desligado';
    if (setting === 'simulador') return deps.env.STRIPE_CARD_SIMULATOR_URL ? 'simulador' : 'desligado';
    if (!isRealSecret(deps.env.STRIPE_SECRET_KEY)) return 'sem_credencial';
    return (await deps.stripeConnectedAccount?.(scope)) ? 'real' : 'sem_credencial';
  },
  async check(scope): Promise<ProviderHealth> {
    const checkedAt = (deps.now?.() ?? new Date()).toISOString();
    const setting = deps.env.PAYMENT_CARD_PROVIDER ?? 'none';
    if (setting === 'none') return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Cartão desligado neste ambiente.' };
    if (setting === 'stripe' && !isRealSecret(deps.env.STRIPE_SECRET_KEY)) {
      return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Pronto, aguardando a chave do Stripe da plataforma.' };
    }
    const account = await deps.stripeConnectedAccount?.(scope);
    let adapter: StripeCardLinkAdapter | null;
    try {
      adapter = createStripeCardLinkAdapter({
        PAYMENT_CARD_PROVIDER: setting,
        STRIPE_SECRET_KEY: setting === 'simulador' ? (deps.env.STRIPE_SECRET_KEY ?? SIMULATOR_KEY) : deps.env.STRIPE_SECRET_KEY,
        STRIPE_CONNECT_WEBHOOK_SECRET: deps.env.STRIPE_CONNECT_WEBHOOK_SECRET,
        STRIPE_CARD_SIMULATOR_URL: deps.env.STRIPE_CARD_SIMULATOR_URL,
        APP_PUBLIC_URL: deps.env.APP_PUBLIC_URL,
      }, { connectedAccountId: setting === 'simulador' ? (account ?? SIMULATOR_ACCOUNT) : account });
    } catch {
      return { status: 'falha', checkedAt, latencyMs: null, message: 'A configuração do cartão (Stripe) está inválida neste ambiente.' };
    }
    if (!adapter) return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Cartão desligado neste ambiente.' };
    return adapter.healthCheck();
  },
  nextAction(mode, health) {
    if (mode === 'sem_credencial') return 'Pronto, aguardando credencial: conecte a conta Stripe da empresa em Integrações.';
    if (mode === 'desligado') return 'Desligado neste ambiente: o link de cartão fica indisponível.';
    if (health?.status === 'degradado') return 'Termine o cadastro da conta no Stripe para aceitar cartão.';
    if (health?.status === 'falha') return 'Links de cartão novos ficam parados; confira a conta Stripe.';
    if (mode === 'simulador') return 'Simulador local, só para teste.';
    return null;
  },
});
