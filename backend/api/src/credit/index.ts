/**
 * F2-B5: consulta de crédito — porta, adaptador Serasa, histórico e serviço. A escolha do provedor
 * vem do ambiente (CREDIT_PROVIDER, validado em config/env.ts):
 *   none      → sem provedor (padrão): "Pronto, aguardando credencial"; a API responde 503
 *               CREDIT_PROVIDER_NOT_CONFIGURED;
 *   simulador → simulador local no mesmo contrato (scripts/simuladores/serasa-simulador.ts), só
 *               loopback e nunca em produção;
 *   serasa    → API real da Serasa (só https, só endereço público, credencial plugada pela dona).
 */
import { SERASA_SIMULATOR_DEFAULT_CLIENT_ID, SERASA_SIMULATOR_DEFAULT_CLIENT_SECRET } from './simulator-defaults.js';
import { SerasaAdapter } from './serasa.adapter.js';
import { leavingPort } from '../security/leaving-port.js';

import type { AppEnv } from '../config/env.js';
import type { CreditCheckProvider } from './credit-check.port.js';

export * from './credit-check.port.js';
export * from './serasa.adapter.js';
export * from './credit-checks.repository.js';
export * from './credit-check.service.js';

export type CreditProviderSetting = AppEnv['CREDIT_PROVIDER'];

type CreditEnv = Pick<AppEnv, 'CREDIT_PROVIDER' | 'SERASA_BASE_URL' | 'SERASA_CLIENT_ID' | 'SERASA_CLIENT_SECRET'>;

export function createCreditCheckProvider(env: CreditEnv): CreditCheckProvider | null {
  const provider = creditProviderOf(env);
  return provider && leavingPort('consulta de crédito', provider);
}

function creditProviderOf(env: CreditEnv): CreditCheckProvider | null {
  if (env.CREDIT_PROVIDER === 'none') return null;
  if (env.CREDIT_PROVIDER === 'simulador') {
    return new SerasaAdapter({
      baseUrl: env.SERASA_BASE_URL,
      network: 'loopback',
      clientId: env.SERASA_CLIENT_ID ?? SERASA_SIMULATOR_DEFAULT_CLIENT_ID,
      clientSecret: env.SERASA_CLIENT_SECRET ?? SERASA_SIMULATOR_DEFAULT_CLIENT_SECRET,
    });
  }
  // F2-FIX6: serasa sem credencial de verdade não lança (derrubaria a subida da API): fica sem
  // provedor e a consulta responde 503 "pronta, aguardando credencial".
  if (!hasSerasaCredential(env)) return null;
  return new SerasaAdapter({
    baseUrl: env.SERASA_BASE_URL,
    network: 'public',
    clientId: env.SERASA_CLIENT_ID!,
    clientSecret: env.SERASA_CLIENT_SECRET!,
  });
}

/** Id e segredo da Serasa preenchidos e que não são texto de exemplo (placeholder/replace-with). */
export function hasSerasaCredential(env: Pick<AppEnv, 'SERASA_CLIENT_ID' | 'SERASA_CLIENT_SECRET'>): boolean {
  return [env.SERASA_CLIENT_ID, env.SERASA_CLIENT_SECRET].every((secret) => typeof secret === 'string' && secret.length > 0 && !/placeholder|replace-with/iu.test(secret));
}

/**
 * Estado honesto para o cartão "Consulta de crédito (Serasa)" da tela de integrações
 * (src/pages/settings/integration-status.ts): provedor pago, então sem credencial fica
 * "Pronto, aguardando credencial"; `simulador` é só para teste; `serasa` com credencial é real.
 */
export type CreditCheckIntegrationStatus = {
  id: 'consulta-credito';
  provider: CreditProviderSetting;
  mode: 'real' | 'simulador' | 'sem_credencial';
};

export function creditCheckIntegrationStatus(env: Pick<AppEnv, 'CREDIT_PROVIDER'> & Partial<Pick<AppEnv, 'SERASA_CLIENT_ID' | 'SERASA_CLIENT_SECRET'>>): CreditCheckIntegrationStatus {
  const mode = env.CREDIT_PROVIDER === 'serasa'
    ? (hasSerasaCredential({ SERASA_CLIENT_ID: env.SERASA_CLIENT_ID, SERASA_CLIENT_SECRET: env.SERASA_CLIENT_SECRET }) ? 'real' : 'sem_credencial')
    : env.CREDIT_PROVIDER === 'simulador' ? 'simulador' : 'sem_credencial';
  return { id: 'consulta-credito', provider: env.CREDIT_PROVIDER, mode };
}
