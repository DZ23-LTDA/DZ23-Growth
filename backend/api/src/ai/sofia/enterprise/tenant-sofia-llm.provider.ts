import {
  OllamaSofiaLlmProvider,
  OpenAiCompatibleSofiaLlmProvider,
} from './sofia-llm.provider.js';
import {
  createOllamaSafeFetch,
  normalizeOllamaBearerToken,
  normalizeOllamaModel,
} from '../../../integration-connections/ollama-integration.consumer.js';
import { IntegrationConnectionError } from '../../../integration-connections/integration-connection.errors.js';

import type {
  SofiaLlmGenerateInput,
  SofiaLlmGenerateResult,
  SofiaLlmProvider,
} from './sofia-enterprise.types.js';

// D22: a Sofia usa DeepSeek e, como alternativa, Ollama Cloud.
export type TenantSofiaLlmProviderId = 'deepseek' | 'ollama_cloud';

export type TenantSofiaLlmCredential = {
  apiKey: string;
  baseUrl?: string;
};

export type TenantSofiaLlmCredentialSet = {
  credentials: Readonly<Record<string, string>>;
  baseUrl?: string;
};

export interface TenantSofiaLlmCredentialResolver {
  resolveCredential(
    scope: { tenantId: string; companyId: string },
    providerId: TenantSofiaLlmProviderId,
  ): Promise<TenantSofiaLlmCredential | undefined>;
  resolveCredentialSet?(
    scope: { tenantId: string; companyId: string },
    providerId: TenantSofiaLlmProviderId,
  ): Promise<TenantSofiaLlmCredentialSet | undefined>;
}

export type TenantAwareSofiaLlmProviderOptions = {
  resolver: TenantSofiaLlmCredentialResolver;
  fallback?: SofiaLlmProvider;
  fetch?: typeof fetch;
  providerOrder?: readonly TenantSofiaLlmProviderId[];
  safeOllamaFetchFactory?: (baseUrl: string, bearerToken: string) => typeof fetch;
  concurrencyLimiter?: {
    acquire(scope: { tenantId: string; companyId: string }): Promise<(() => Promise<void>) | undefined>;
  };
  auditOperation?: (
    scope: { tenantId: string; companyId: string },
    providerId: TenantSofiaLlmProviderId,
    outcome: 'success' | 'failure',
    errorCode?: string,
  ) => Promise<void>;
};

const defaultProviderOrder: readonly TenantSofiaLlmProviderId[] = [
  'deepseek',
  'ollama_cloud',
];
const DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
const activeByScope = new Map<string, number>();

export class TenantAwareSofiaLlmProvider implements SofiaLlmProvider {
  private readonly fetchImpl: typeof fetch;
  private readonly providerOrder: readonly TenantSofiaLlmProviderId[];
  constructor(private readonly options: TenantAwareSofiaLlmProviderOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.providerOrder = options.providerOrder ?? defaultProviderOrder;
  }

  async generate(input: SofiaLlmGenerateInput): Promise<SofiaLlmGenerateResult> {
    if (input.tenantId && input.companyId) {
      const scope = { tenantId: input.tenantId, companyId: input.companyId };
      const release = this.options.concurrencyLimiter
        ? await this.options.concurrencyLimiter.acquire(scope)
        : acquireLocalConcurrency(scope);
      if (!release) {
        throw new IntegrationConnectionError(
          'TENANT_AI_CONCURRENCY_LIMIT',
          'Tenant AI concurrency limit exceeded.',
          429,
        );
      }
      try {
        return await this.generateForScope(input, scope);
      } finally {
        await release();
      }
    }

    return this.options.fallback?.generate(input)
      ?? { provider: 'disabled', text: '' };
  }

  private async generateForScope(
    input: SofiaLlmGenerateInput,
    scope: { tenantId: string; companyId: string },
  ): Promise<SofiaLlmGenerateResult> {
      let connectedProviderFailed = false;
      for (const providerId of this.providerOrder) {
        try {
          const provider = await this.resolveProvider(scope, providerId);
          if (!provider) continue;
          connectedProviderFailed = true;
          try {
            const result = await provider.generate(input);
            if (result.provider !== 'disabled' && result.text.trim()) {
              await this.audit(scope, providerId, 'success');
              return result;
            }
          } catch (error) {
            await this.audit(scope, providerId, 'failure', tenantProviderErrorCode(error));
            throw error;
          }
        } catch (error) {
          if (error instanceof TenantConnectedProviderError) {
            connectedProviderFailed = true;
          }
          continue;
        }
      }
      if (connectedProviderFailed) {
        throw new Error('All connected tenant AI providers failed.');
      }

    return this.options.fallback?.generate(input)
      ?? { provider: 'disabled', text: '' };
  }

  private async resolveProvider(
    scope: { tenantId: string; companyId: string },
    providerId: TenantSofiaLlmProviderId,
  ): Promise<SofiaLlmProvider | undefined> {
    if (providerId === 'ollama_cloud') {
      const connection = await this.options.resolver.resolveCredentialSet?.(scope, providerId);
      if (!connection?.baseUrl) return undefined;
      try {
        const model = normalizeOllamaModel(connection.credentials.model);
        const bearerToken = normalizeOllamaBearerToken(connection.credentials.bearerToken);
        return new OllamaSofiaLlmProvider({
          baseUrl: connection.baseUrl,
          model,
          providerName: 'ollama_cloud',
          fetch: this.options.safeOllamaFetchFactory?.(connection.baseUrl, bearerToken)
            ?? createOllamaSafeFetch(connection.baseUrl, bearerToken, {
              timeoutMs: 12_000,
              maxResponseBytes: 1024 * 1024,
            }),
        });
      } catch (error) {
        throw new TenantConnectedProviderError(error);
      }
    }

    const credentialSet = await this.options.resolver.resolveCredentialSet?.(scope, providerId);
    const connection = await this.options.resolver.resolveCredential(scope, providerId);
    const apiKey = credentialSet?.credentials.apiKey?.trim() || connection?.apiKey;
    if (!apiKey) return undefined;
    const model = credentialSet?.credentials.model?.trim() || undefined;

    return new OpenAiCompatibleSofiaLlmProvider({
      apiKey,
      provider: 'deepseek',
      baseUrl: DEEPSEEK_BASE_URL,
      ...(model ? { model } : {}),
      fetch: this.fetchImpl,
    });
  }

  private async audit(
    scope: { tenantId: string; companyId: string },
    providerId: TenantSofiaLlmProviderId,
    outcome: 'success' | 'failure',
    errorCode?: string,
  ): Promise<void> {
    await this.options.auditOperation?.(scope, providerId, outcome, errorCode)
      .catch(() => undefined);
  }

}

class TenantConnectedProviderError extends Error {
  constructor(cause: unknown) {
    super('Connected tenant AI provider is invalid.', { cause });
    this.name = 'TenantConnectedProviderError';
  }
}

function acquireLocalConcurrency(
  scope: { tenantId: string; companyId: string },
): (() => Promise<void>) | undefined {
  const key = JSON.stringify([scope.tenantId, scope.companyId]);
  const active = activeByScope.get(key) ?? 0;
  if (active >= 4) return undefined;
  activeByScope.set(key, active + 1);
  return async () => {
    const remaining = (activeByScope.get(key) ?? 1) - 1;
    if (remaining > 0) activeByScope.set(key, remaining);
    else activeByScope.delete(key);
  };
}

function tenantProviderErrorCode(error: unknown): string {
  if (error instanceof IntegrationConnectionError) return error.code;
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String(error.code);
    if (/^[A-Z0-9_]{3,80}$/u.test(code)) return code;
  }
  return 'TENANT_AI_PROVIDER_FAILED';
}
