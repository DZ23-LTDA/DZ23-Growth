/**
 * F3-E1: roteador dos provedores de cobrança. Decide, por empresa e pelo tipo da cobrança, qual
 * adaptador atende (a escolha da plataforma vem do ambiente; a credencial, da conexão cifrada da
 * empresa em `integration_connections`, via `PaymentConnections`):
 *
 *   boleto_pix      → parceiro regulado (Asaas, E3): PAYMENT_BOLETO_PROVIDER + conexão `parceiro_asaas`;
 *   pix             → Pix do BCB (E2): PAYMENT_PIX_PROVIDER + conexão `pix_bcb`; sem ele, o parceiro;
 *   cartao_link     → Stripe na conta conectada da empresa (E4): PAYMENT_CARD_PROVIDER + conexão
 *                     `stripe_connect` (acct_…); a chave é da plataforma (STRIPE_SECRET_KEY);
 *   pix_automatico  → Pix do BCB (Ruling K1: o Pix Automático padrão é o do BCB).
 *
 * Sem configuração: PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503) com "Pronto, aguardando
 * credencial" e a próxima ação. A CHAVE lógica devolvida (`pix_bcb`, `parceiro_asaas`, `stripe`) é a que a
 * cobrança grava em `fin_charges.provider`: o simulador fala o mesmo contrato e grava a mesma chave, com
 * `simulated: true` (o id do adaptador no simulador do parceiro é "simulador", ambíguo entre provedores).
 * `chargePublicUrl` (página pública da cobrança) vira o retorno do Checkout do cartão.
 *
 * F3-FIX2: os atalhos `forKind`/`byId`/`pixAutomatico` não devolvem mais o adaptador "vivo" (o do Pix
 * prende um agente mTLS até o `close`, e quem chamava o atalho não tinha como liberar). Devolvem um
 * provedor EMPRESTADO: cada chamada de método resolve o adaptador, chama e libera no `finally`. A
 * configuração é conferida na hora do atalho (sem provedor → 503 logo ali). Quem precisa de várias
 * chamadas no mesmo adaptador usa `resolve`/`resolveByKey` e chama `release()`.
 */
import { PaymentProviderError } from './payment-provider.port.js';
import { createPartnerPaymentProvider, PARTNER_ID } from './partner/index.js';
import { createPixProvider } from './pix-bcb/index.js';
import { createStripeCardLinkAdapter } from './stripe-card/index.js';
import { leavingPort } from '../security/leaving-port.js';

import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { PaymentConnections } from './payment-connections.js';
import type { ChargeKind, PaymentProvider, PaymentProviderId, PixAutomaticoProvider } from './payment-provider.port.js';
import type { PartnerEnv, PartnerPaymentProvider } from './partner/index.js';
import type { PixProviderEnv } from './pix-bcb/index.js';
import type { StripeCardEnv } from './stripe-card/index.js';

export type ChargeProviderKey = 'pix_bcb' | 'stripe' | `parceiro_${string}`;

export type PaymentRouterEnv = PixProviderEnv & PartnerEnv & StripeCardEnv;

export interface ResolveOptions {
  /** Página pública da cobrança (`{APP_PUBLIC_URL}/cobranca/<token>`): retorno do Checkout do cartão. */
  chargePublicUrl?: string;
}

export interface ResolvedPaymentProvider {
  key: ChargeProviderKey;
  simulated: boolean;
  provider: PaymentProvider;
  /** Libera recursos do adaptador (agente mTLS do Pix). Sempre chamar no fim. */
  release(): Promise<void>;
}

export interface PaymentProviderRouter {
  /** Sem configuração → PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503). */
  forKind(scope: FinanceScope, kind: ChargeKind, options?: ResolveOptions): Promise<PaymentProvider>;
  byId(scope: FinanceScope, id: PaymentProviderId, options?: ResolveOptions): Promise<PaymentProvider>;
  pixAutomatico(scope: FinanceScope): Promise<PixAutomaticoProvider>;
  partner(scope: FinanceScope): Promise<PartnerPaymentProvider>;
  /** Como `forKind`, com a chave lógica que a cobrança grava. */
  resolve(scope: FinanceScope, kind: ChargeKind, options?: ResolveOptions): Promise<ResolvedPaymentProvider>;
  /** O provedor de uma cobrança já gravada (pela chave lógica `fin_charges.provider`). */
  resolveByKey(scope: FinanceScope, key: string, options?: ResolveOptions): Promise<ResolvedPaymentProvider>;
}

const LOCAL: readonly ['verifyWebhook'] = ['verifyWebhook'];
/** F7-FIX-K4C (A1): o provedor de cobrança, qualquer que seja, marcado como saída do DZ23. Quem o usa pede por aqui. */
export function leavingRouter<Router extends Pick<PaymentProviderRouter, 'pixAutomatico'> & Partial<PaymentProviderRouter>>(router: Router): Router {
  const marked = <P extends PaymentProvider>(provider: P): P => leavingPort('cobrança', provider, LOCAL);
  const resolved = (found: ResolvedPaymentProvider): ResolvedPaymentProvider => ({ ...found, provider: marked(found.provider), release: () => found.release() });
  return Object.assign(Object.create(router) as Router, {
    pixAutomatico: async (scope: FinanceScope) => leavingPort('cobrança', await router.pixAutomatico(scope)),
    ...(router.forKind ? { forKind: async (...args: Parameters<PaymentProviderRouter['forKind']>) => marked(await router.forKind!(...args)) } : {}),
    ...(router.byId ? { byId: async (...args: Parameters<PaymentProviderRouter['byId']>) => marked(await router.byId!(...args)) } : {}),
    ...(router.partner ? { partner: async (scope: FinanceScope) => marked(await router.partner!(scope)) } : {}),
    ...(router.resolve ? { resolve: async (...args: Parameters<PaymentProviderRouter['resolve']>) => resolved(await router.resolve!(...args)) } : {}),
    ...(router.resolveByKey ? { resolveByKey: async (...args: Parameters<PaymentProviderRouter['resolveByKey']>) => resolved(await router.resolveByKey!(...args)) } : {}),
  });
}

/** Conta e chave falsas do simulador do Stripe (não são segredo; só valem em 127.0.0.1). */
const STRIPE_SIMULATOR_ACCOUNT = 'acct_simulador';
const STRIPE_SIMULATOR_KEY = 'sk_test_simulador';
const PARTNER_KEY: ChargeProviderKey = `parceiro_${PARTNER_ID}`;

const MESSAGES = {
  boleto: 'Pronto, aguardando credencial: para gerar boleto com Pix, cadastre a chave da subconta da empresa no parceiro de cobrança em Integrações.',
  pix: 'Pronto, aguardando credencial: para gerar Pix, cadastre o PSP Pix da empresa (ou o parceiro de cobrança) em Integrações.',
  card: 'Pronto, aguardando credencial: para gerar link de cartão, conecte a conta Stripe da empresa em Integrações.',
  automatico: 'Pronto, aguardando credencial: para o Pix Automático, cadastre o PSP Pix da empresa em Integrações.',
  unknown: 'Pronto, aguardando credencial: este provedor de cobrança não está ligado neste ambiente.',
} as const;

function notConfigured(message: string): PaymentProviderError {
  const error = new PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503, message);
  // A mensagem é feita para a pessoa (próxima ação), não um detalhe interno.
  (error as PaymentProviderError & { expose: boolean }).expose = true;
  return error;
}

const noop = async () => undefined;

/**
 * Provedor emprestado: confere a configuração (e libera) agora; cada método resolve de novo, chama e
 * libera no `finally`, até quando a chamada falha. Propriedades que não são função (`id`, `supports`)
 * vêm da conferência.
 */
async function lend<P extends object>(acquire: () => Promise<{ target: P; release: () => Promise<void> }>): Promise<P> {
  const probe = await acquire();
  const snapshot = probe.target;
  await probe.release().catch(() => undefined);
  return new Proxy(snapshot, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        const lent = await acquire();
        try {
          return await (Reflect.get(lent.target, property) as (...params: unknown[]) => Promise<unknown>).apply(lent.target, args);
        } finally {
          await lent.release().catch(() => undefined);
        }
      };
    },
  });
}

export function createPaymentProviderRouter(options: { env: PaymentRouterEnv; connections: PaymentConnections }): PaymentProviderRouter {
  const { env, connections } = options;

  const pix = async (scope: FinanceScope): Promise<(ResolvedPaymentProvider & { automatico: PixAutomaticoProvider }) | null> => {
    if (env.PAYMENT_PIX_PROVIDER === 'none') return null;
    const connection = await connections.pix(scope);
    if (env.PAYMENT_PIX_PROVIDER === 'pix_bcb' && connection === null) return null;
    try {
      const adapter = createPixProvider(env, connection);
      return { key: 'pix_bcb', simulated: env.PAYMENT_PIX_PROVIDER === 'simulador', provider: adapter, automatico: adapter, release: () => adapter.close() };
    } catch (error) {
      if (error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED') return null;
      throw error;
    }
  };

  const partner = async (scope: FinanceScope): Promise<(ResolvedPaymentProvider & { provider: PartnerPaymentProvider }) | null> => {
    if (env.PAYMENT_BOLETO_PROVIDER === 'none') return null;
    const credential = await connections.partner(scope);
    const adapter = createPartnerPaymentProvider(env, credential, 'boleto');
    if (!adapter) return null;
    return { key: PARTNER_KEY, simulated: env.PAYMENT_BOLETO_PROVIDER === 'simulador', provider: adapter, release: noop };
  };

  const card = async (scope: FinanceScope, resolveOptions: ResolveOptions): Promise<ResolvedPaymentProvider | null> => {
    const setting = env.PAYMENT_CARD_PROVIDER ?? 'none';
    if (setting === 'none') return null;
    const simulated = setting === 'simulador';
    const account = (await connections.stripeAccount(scope)) ?? (simulated ? STRIPE_SIMULATOR_ACCOUNT : undefined);
    if (!account) return null;
    if (!simulated && !env.STRIPE_SECRET_KEY) return null;
    const adapter = createStripeCardLinkAdapter(
      { ...env, STRIPE_SECRET_KEY: simulated ? (env.STRIPE_SECRET_KEY ?? STRIPE_SIMULATOR_KEY) : env.STRIPE_SECRET_KEY },
      { connectedAccountId: account, ...(resolveOptions.chargePublicUrl ? { chargePublicUrl: resolveOptions.chargePublicUrl } : {}) },
    );
    if (!adapter) return null;
    return { key: 'stripe', simulated, provider: adapter, release: noop };
  };

  const resolve = async (scope: FinanceScope, kind: ChargeKind, resolveOptions: ResolveOptions = {}): Promise<ResolvedPaymentProvider> => {
    switch (kind) {
      case 'boleto_pix':
        return (await partner(scope)) ?? Promise.reject(notConfigured(MESSAGES.boleto));
      case 'pix':
        return (await pix(scope)) ?? (await partner(scope)) ?? Promise.reject(notConfigured(MESSAGES.pix));
      case 'cartao_link':
        return (await card(scope, resolveOptions)) ?? Promise.reject(notConfigured(MESSAGES.card));
      case 'pix_automatico':
        return (await pix(scope)) ?? Promise.reject(notConfigured(MESSAGES.automatico));
      default:
        throw notConfigured(MESSAGES.unknown);
    }
  };

  const resolveByKey = async (scope: FinanceScope, key: string, resolveOptions: ResolveOptions = {}): Promise<ResolvedPaymentProvider> => {
    if (key === 'pix_bcb') return (await pix(scope)) ?? Promise.reject(notConfigured(MESSAGES.pix));
    if (key === 'stripe') return (await card(scope, resolveOptions)) ?? Promise.reject(notConfigured(MESSAGES.card));
    if (key === PARTNER_KEY) return (await partner(scope)) ?? Promise.reject(notConfigured(MESSAGES.boleto));
    throw notConfigured(MESSAGES.unknown);
  };

  return {
    resolve,
    resolveByKey,
    forKind: (scope, kind, resolveOptions) => lend(async () => {
      const resolved = await resolve(scope, kind, resolveOptions);
      return { target: resolved.provider, release: resolved.release };
    }),
    byId: (scope, id, resolveOptions) => lend(async () => {
      const resolved = await resolveByKey(scope, id, resolveOptions);
      return { target: resolved.provider, release: resolved.release };
    }),
    pixAutomatico: (scope) => lend(async () => {
      const resolved = await pix(scope);
      if (!resolved) throw notConfigured(MESSAGES.automatico);
      return { target: resolved.automatico, release: resolved.release };
    }),
    partner: async (scope) => {
      const resolved = await partner(scope);
      if (!resolved) throw notConfigured(MESSAGES.boleto);
      return resolved.provider;
    },
  };
}
