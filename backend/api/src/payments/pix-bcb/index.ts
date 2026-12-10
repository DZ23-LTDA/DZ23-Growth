/**
 * F3-E2: Pix pelo padrão da API Pix do Banco Central — adaptador, tipos e fábrica.
 *
 * A escolha vem do ambiente (`PAYMENT_PIX_PROVIDER`, validado em config/env.ts):
 *   none      → padrão: "pronto, aguardando credencial" (503 PAYMENT_PROVIDER_NOT_CONFIGURED);
 *   simulador → simulador local no mesmo contrato (scripts/simuladores/pix-bcb-simulador.ts), só
 *               loopback (`PIX_SIMULATOR_URL`) e nunca em produção;
 *   pix_bcb   → PSP real da empresa; a credencial (raiz da API, client id/segredo, certificado PFX
 *               e senha, chave Pix) fica cifrada em `integration_connections` (provedor `pix_bcb`).
 */
import type { ProviderHealth } from '../../integrations/provider-health.types.js';
import { PaymentProviderError } from '../payment-provider.port.js';
import { PixBcbAdapter } from './pix-bcb.adapter.js';
import type { PixBcbConnectionConfig } from './pix-bcb.types.js';

export * from './pix-bcb.adapter.js';
export * from './pix-bcb.types.js';

export type PixProviderSetting = 'none' | 'simulador' | 'pix_bcb';

/** Recorte do ambiente que a fábrica lê (os nomes entram em config/env.ts pela junção). */
export interface PixProviderEnv {
  PAYMENT_PIX_PROVIDER: PixProviderSetting;
  PIX_SIMULATOR_URL: string;
  NODE_ENV?: string;
}

/** Credencial falsa do próprio simulador (não é segredo; só vale em 127.0.0.1). */
export const PIX_SIMULATOR_DEFAULTS = Object.freeze({
  clientId: 'sim-client',
  clientSecret: 'sim-secret',
  pixKey: 'simulador@dz23.test',
  merchantName: 'DZ23 SIMULADOR',
  merchantCity: 'SAO PAULO',
  receiverAccount: Object.freeze({ conta: '0000001', tipoConta: 'CORRENTE' as const, agencia: '0001' }),
});

const NOT_CONFIGURED_MESSAGE = 'Pix pelo Banco Central: pronto, aguardando credencial. Cadastre o PSP da empresa (client id, segredo, certificado e chave Pix) em Integrações.';

function notConfigured(): PaymentProviderError {
  return new PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503, NOT_CONFIGURED_MESSAGE);
}

export function createPixProvider(
  env: PixProviderEnv,
  connection: PixBcbConnectionConfig | null,
  options: { now?: () => Date; timeoutMs?: number } = {},
): PixBcbAdapter {
  if (env.PAYMENT_PIX_PROVIDER === 'simulador') {
    if (env.NODE_ENV === 'production') throw new Error('PIX_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
    return new PixBcbAdapter({
      network: 'loopback',
      baseUrl: env.PIX_SIMULATOR_URL,
      clientId: PIX_SIMULATOR_DEFAULTS.clientId,
      clientSecret: PIX_SIMULATOR_DEFAULTS.clientSecret,
      pixKey: connection?.pixKey ?? PIX_SIMULATOR_DEFAULTS.pixKey,
      merchantName: connection?.merchantName ?? PIX_SIMULATOR_DEFAULTS.merchantName,
      merchantCity: connection?.merchantCity ?? PIX_SIMULATOR_DEFAULTS.merchantCity,
      receiverAccount: connection?.receiverAccount ?? { ...PIX_SIMULATOR_DEFAULTS.receiverAccount },
      ...options,
    });
  }
  if (env.PAYMENT_PIX_PROVIDER !== 'pix_bcb' || connection === null) throw notConfigured();
  return new PixBcbAdapter({
    network: 'psp',
    baseUrl: connection.baseUrl,
    ...(connection.tokenUrl !== undefined ? { tokenUrl: connection.tokenUrl } : {}),
    clientId: connection.clientId,
    clientSecret: connection.clientSecret,
    certificatePfx: connection.certificatePfx,
    certificatePassphrase: connection.certificatePassphrase,
    pixKey: connection.pixKey,
    merchantName: connection.merchantName,
    merchantCity: connection.merchantCity,
    ...(connection.receiverAccount !== undefined ? { receiverAccount: connection.receiverAccount } : {}),
    ...options,
  });
}

/** Estado honesto para o cartão "Pix (Banco Central)" da tela de integrações (F1 lê). */
export type PixIntegrationStatus = {
  id: 'pix-bcb';
  provider: PixProviderSetting;
  mode: 'real' | 'simulador' | 'desligado';
};

export function pixIntegrationStatus(env: Pick<PixProviderEnv, 'PAYMENT_PIX_PROVIDER'>): PixIntegrationStatus {
  const mode = env.PAYMENT_PIX_PROVIDER === 'pix_bcb' ? 'real' : env.PAYMENT_PIX_PROVIDER === 'simulador' ? 'simulador' : 'desligado';
  return { id: 'pix-bcb', provider: env.PAYMENT_PIX_PROVIDER, mode };
}

/** Saúde para a F1: sem credencial não chama a rede; com credencial, só pede token (sem custo, sem dado de cliente). */
export async function pixProviderHealth(env: PixProviderEnv, connection: PixBcbConnectionConfig | null): Promise<ProviderHealth> {
  let adapter: PixBcbAdapter;
  try {
    adapter = createPixProvider(env, connection);
  } catch (error) {
    const notConfiguredError = error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED';
    return {
      status: notConfiguredError ? 'nao_configurado' : 'falha',
      checkedAt: new Date().toISOString(),
      latencyMs: null,
      message: notConfiguredError ? NOT_CONFIGURED_MESSAGE : 'A configuração do Pix está inválida. Revise a conexão em Integrações.',
    };
  }
  try {
    return await adapter.healthCheck();
  } finally {
    await adapter.close();
  }
}
