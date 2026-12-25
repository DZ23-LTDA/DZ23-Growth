/**
 * F7-A6: entrada do módulo das lojas. Quem usa pede o provedor por aqui e pergunta ao `profile` o que a loja tem.
 */
import { assertMarketplaceEnv, type MarketplaceEnv } from './marketplace-env.js';
import { MarketplaceError, type MarketplaceId, type MarketplaceProvider } from './marketplace.port.js';
import { SimulatorMarketplaceProvider } from './providers/simulador/adapter.js';
import { leavingPort } from '../security/leaving-port.js';

export * from './backoff.js';
export * from './capabilities.js';
export * from './connection-definitions.js';
export * from './decimal-money.js';
export * from './marketplace-env.js';
export * from './marketplace.port.js';

/** Adaptadores reais, por loja. Entram com a C6 e a E5 (junção). */
export type MarketplaceAdapterFactory = () => MarketplaceProvider;
const marked = (provider: MarketplaceProvider): MarketplaceProvider => leavingPort('loja', provider, ['authorizeUrl', 'verifyNotification']);
const REAL_ADAPTERS: Partial<Record<MarketplaceId, MarketplaceAdapterFactory>> = {};

/**
 * O provedor da loja. Confere o ambiente de novo: mesmo com a configuração montada à mão, produção não cria o simulador.
 * Sem adaptador real (ou desligado), responde "conecte a loja".
 */
export function createMarketplaceProvider(input: { store: MarketplaceId; env: MarketplaceEnv; now?: () => Date }): MarketplaceProvider {
  assertMarketplaceEnv(input.env);
  if (input.env.MARKETPLACE_PROVIDER === 'simulador') {
    return marked(new SimulatorMarketplaceProvider({ store: input.store, baseUrl: input.env.MARKETPLACES_SIMULATOR_URL, ...(input.now ? { now: input.now } : {}) }));
  }
  const factory = input.env.MARKETPLACE_PROVIDER === 'conexao' ? REAL_ADAPTERS[input.store] : undefined;
  if (!factory) throw new MarketplaceError('not_attempted', 'MARKETPLACE_CONNECTION_REQUIRED');
  return marked(factory());
}
