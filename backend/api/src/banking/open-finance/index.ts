/**
 * F3-D2: Open Finance — porta, adaptadores e escolha do provedor pelo ambiente
 * (OPEN_FINANCE_PROVIDER, validado em config/env.ts pela junção da D2):
 *   none      → sem provedor (padrão): "Pronto, aguardando credencial"; quem chama responde
 *               503 BANKING_NOT_CONFIGURED;
 *   simulador → simulador local (scripts/simuladores/open-finance-simulador.ts, porta 4620), só URL
 *               de loopback e nunca em produção;
 *   polp      → Polp API v2 (só https). Sem id e segredo de verdade, todas as chamadas respondem
 *               503 BANKING_NOT_CONFIGURED. Com eles, revogar e a saúde funcionam; o resto segue
 *               BLOCKED (aguardando documentação/credencial — ver polp.adapter.ts).
 *
 * A credencial é da PLATAFORMA (ambiente); nunca por empresa. Nenhuma função aqui imprime segredo.
 */
import { BankingProviderError, type BankingProvider, type BankingWebhookEvent, type ProviderHealth } from './banking-provider.port.js';
import { isLoopbackHost } from './http.js';
import { POLP_DEFAULT_BASE_URL, PolpBankingAdapter } from './polp.adapter.js';
import {
  OPEN_FINANCE_SIMULATOR_DEFAULT_BASE_URL,
  OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_ID,
  OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_SECRET,
  OPEN_FINANCE_SIMULATOR_DEFAULT_WEBHOOK_SECRET,
  SimulatorBankingAdapter,
} from './simulator-banking.adapter.js';
import { leavingPort } from '../../security/leaving-port.js';

export * from './banking-provider.port.js';
export { OPEN_FINANCE_TIMEOUT_MS } from './http.js';
export * from './polp.adapter.js';
export * from './simulator-banking.adapter.js';

export const OPEN_FINANCE_PROVIDERS = ['none', 'simulador', 'polp'] as const;
export type OpenFinanceProviderSetting = (typeof OPEN_FINANCE_PROVIDERS)[number];

/** Nomes das variáveis (os mesmos da junção em config/env.ts); valores só do ambiente. */
export interface OpenFinanceEnv {
  NODE_ENV?: string;
  OPEN_FINANCE_PROVIDER?: string;
  OPEN_FINANCE_API_BASE_URL?: string;
  OPEN_FINANCE_CLIENT_ID?: string;
  OPEN_FINANCE_CLIENT_SECRET?: string;
  OPEN_FINANCE_WEBHOOK_SECRET?: string;
  OPEN_FINANCE_REDIRECT_URL?: string;
}

function providerSetting(env: OpenFinanceEnv): OpenFinanceProviderSetting {
  const value = env.OPEN_FINANCE_PROVIDER ?? 'none';
  if (!(OPEN_FINANCE_PROVIDERS as readonly string[]).includes(value)) throw new Error('OPEN_FINANCE_PROVIDER_INVALID: use none, simulador ou polp.');
  return value as OpenFinanceProviderSetting;
}

/** Texto preenchido que não é exemplo (placeholder/replace-with). */
function isRealSecret(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !/placeholder|replace-with/iu.test(value);
}

export function hasOpenFinanceCredential(env: OpenFinanceEnv): boolean {
  return isRealSecret(env.OPEN_FINANCE_CLIENT_ID) && isRealSecret(env.OPEN_FINANCE_CLIENT_SECRET);
}

const notConfigured = () => new BankingProviderError('BANKING_NOT_CONFIGURED');

/** Provedor escolhido sem credencial: toda chamada 503, saúde "nao_configurado" sem tocar na rede. */
export class NotConfiguredBankingProvider implements BankingProvider {
  constructor(readonly id: BankingProvider['id']) {}

  async createConnectLink(): Promise<{ url: string; expiresAt: string }> {
    throw notConfigured();
  }

  async exchangeCallback(): Promise<{ itemId: string; consentExpiresAt: string | null }> {
    throw notConfigured();
  }

  async listAccounts(): Promise<never[]> {
    throw notConfigured();
  }

  async listTransactions(): Promise<{ transactions: never[]; nextCursor: null }> {
    throw notConfigured();
  }

  async revoke(): Promise<void> {
    throw notConfigured();
  }

  verifyWebhook(): BankingWebhookEvent {
    throw notConfigured();
  }

  async healthCheck(): Promise<ProviderHealth> {
    return { status: 'nao_configurado', checkedAt: new Date().toISOString(), latencyMs: null, message: 'Pronto, aguardando credencial do provedor de Open Finance.' };
  }
}

/**
 * Cria o provedor pelo ambiente. `none` → null (quem chama responde 503 BANKING_NOT_CONFIGURED).
 * Recusa (lança) configuração perigosa: simulador em produção ou fora de loopback; polp sem https.
 */
export function createBankingProvider(env: OpenFinanceEnv, options: { fetch?: typeof fetch } = {}): BankingProvider | null {
  const provider = bankingProviderOf(env, options);
  return provider && leavingPort('banco', provider, ['verifyWebhook']);
}

function bankingProviderOf(env: OpenFinanceEnv, options: { fetch?: typeof fetch }): BankingProvider | null {
  const provider = providerSetting(env);
  if (provider === 'none') return null;
  if (provider === 'simulador') {
    if (env.NODE_ENV === 'production') throw new Error('OPEN_FINANCE_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção use OPEN_FINANCE_PROVIDER=polp (com a credencial) ou none.');
    const baseUrl = env.OPEN_FINANCE_API_BASE_URL ?? OPEN_FINANCE_SIMULATOR_DEFAULT_BASE_URL;
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new Error('OPEN_FINANCE_SIMULATOR_REQUIRES_LOOPBACK: o simulador roda em 127.0.0.1, localhost ou ::1.');
    }
    if (!isLoopbackHost(parsed)) throw new Error('OPEN_FINANCE_SIMULATOR_REQUIRES_LOOPBACK: o simulador roda em 127.0.0.1, localhost ou ::1.');
    return new SimulatorBankingAdapter({
      baseUrl,
      clientId: isRealSecret(env.OPEN_FINANCE_CLIENT_ID) ? env.OPEN_FINANCE_CLIENT_ID : OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_ID,
      clientSecret: isRealSecret(env.OPEN_FINANCE_CLIENT_SECRET) ? env.OPEN_FINANCE_CLIENT_SECRET : OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_SECRET,
      webhookSecret: isRealSecret(env.OPEN_FINANCE_WEBHOOK_SECRET) ? env.OPEN_FINANCE_WEBHOOK_SECRET : OPEN_FINANCE_SIMULATOR_DEFAULT_WEBHOOK_SECRET,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }
  const baseUrl = env.OPEN_FINANCE_API_BASE_URL ?? POLP_DEFAULT_BASE_URL;
  if (!/^https:\/\//iu.test(baseUrl)) throw new Error('OPEN_FINANCE_BASE_URL_MUST_USE_HTTPS: a Polp só é consultada por https.');
  if (!hasOpenFinanceCredential(env)) return new NotConfiguredBankingProvider('polp');
  return new PolpBankingAdapter({
    baseUrl,
    network: 'public',
    clientId: env.OPEN_FINANCE_CLIENT_ID!,
    clientSecret: env.OPEN_FINANCE_CLIENT_SECRET!,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
}

/** Estado honesto para o cartão "Open Finance" da tela de integrações (lido pela F1). */
export type OpenFinanceIntegrationStatus = {
  id: 'open-finance';
  provider: OpenFinanceProviderSetting;
  mode: 'real' | 'simulador' | 'sem_credencial';
};

export function openFinanceIntegrationStatus(env: OpenFinanceEnv): OpenFinanceIntegrationStatus {
  const provider = providerSetting(env);
  const mode = provider === 'polp' ? (hasOpenFinanceCredential(env) ? 'real' : 'sem_credencial') : provider === 'simulador' ? 'simulador' : 'sem_credencial';
  return { id: 'open-finance', provider, mode };
}
