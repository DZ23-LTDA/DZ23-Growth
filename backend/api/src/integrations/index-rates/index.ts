/**
 * F2-D2: índices de reajuste (IPCA, IGP-M, INPC) do Banco Central — porta, adaptador SGS, cache e
 * serviço. A escolha do provedor vem do ambiente (INDEX_RATES_PROVIDER, validado em config/env.ts):
 *   bcb       → SGS público, só https e endereço público (padrão: não exige credencial);
 *   simulador → simulador local no mesmo contrato (scripts/simuladores/bcb-sgs-simulador.ts),
 *               só loopback e nunca em produção;
 *   none      → sem provedor: só o cache vale; o que faltar sai como INDEX_RATES_NOT_CONFIGURED.
 */
import type { AppEnv } from '../../config/env.js';
import { BcbSgsAdapter } from './bcb-sgs.adapter.js';
import type { IndexRateProvider, IndexRateSource } from './index-rate.port.js';

export * from './index-rate.port.js';
export * from './bcb-sgs.adapter.js';
export * from './index-rates.repository.js';
export * from './index-rates.service.js';

export type IndexRatesProviderSetting = AppEnv['INDEX_RATES_PROVIDER'];

export function createIndexRateProvider(
  env: Pick<AppEnv, 'INDEX_RATES_PROVIDER' | 'BCB_SGS_BASE_URL'>,
): { provider: IndexRateProvider | null; source: IndexRateSource | null } {
  if (env.INDEX_RATES_PROVIDER === 'none') return { provider: null, source: null };
  if (env.INDEX_RATES_PROVIDER === 'simulador') {
    return { provider: new BcbSgsAdapter({ baseUrl: env.BCB_SGS_BASE_URL, network: 'loopback' }), source: 'simulador' };
  }
  return { provider: new BcbSgsAdapter({ baseUrl: env.BCB_SGS_BASE_URL, network: 'public' }), source: 'bcb-sgs' };
}

/**
 * Estado honesto para o cartão "Índices de reajuste (Banco Central)" da tela de integrações
 * (src/pages/settings/integration-status.ts): o SGS é público, então `bcb` já está pronto, sem
 * credencial; `simulador` é só para teste; `none` está desligado.
 */
export type IndexRatesIntegrationStatus = {
  id: 'indices-reajuste';
  provider: IndexRatesProviderSetting;
  mode: 'real' | 'simulador' | 'desligado';
};

export function indexRatesIntegrationStatus(env: Pick<AppEnv, 'INDEX_RATES_PROVIDER'>): IndexRatesIntegrationStatus {
  const mode = env.INDEX_RATES_PROVIDER === 'bcb' ? 'real' : env.INDEX_RATES_PROVIDER === 'simulador' ? 'simulador' : 'desligado';
  return { id: 'indices-reajuste', provider: env.INDEX_RATES_PROVIDER, mode };
}
