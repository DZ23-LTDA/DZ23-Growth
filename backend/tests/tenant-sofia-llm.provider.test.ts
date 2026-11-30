import { describe, expect, it, vi } from 'vitest';

import { TenantAwareSofiaLlmProvider } from '../api/src/ai/sofia/enterprise/tenant-sofia-llm.provider.js';

import type { SofiaLlmProvider } from '../api/src/ai/sofia/enterprise/sofia-enterprise.types.js';
import type { TenantSofiaLlmCredentialResolver } from '../api/src/ai/sofia/enterprise/tenant-sofia-llm.provider.js';

const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
const input = {
  ...scope,
  messages: [{ role: 'user' as const, content: 'Olá' }],
};

function resolver(
  credentials: Partial<Record<'deepseek', string>> = {},
): TenantSofiaLlmCredentialResolver {
  return {
    resolveCredential: vi.fn(async (resolvedScope, providerId) => {
      expect(resolvedScope).toEqual(scope);
      const apiKey = providerId === 'ollama_cloud'
        ? undefined
        : credentials[providerId as keyof typeof credentials];
      return apiKey ? { apiKey } : undefined;
    }),
    resolveCredentialSet: vi.fn(async () => undefined),
  };
}

describe('TenantAwareSofiaLlmProvider', () => {
  it('routes DeepSeek through its tenant-scoped inference endpoint with the deepseek-flash default model', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'Resposta BYOK' } }],
    }), { status: 200 }));
    const tenantResolver: TenantSofiaLlmCredentialResolver = {
      resolveCredential: vi.fn(async (_resolvedScope, requestedProvider) => requestedProvider === 'deepseek'
        ? { apiKey: 'tenant-provider-secret-key' }
        : undefined),
      resolveCredentialSet: vi.fn(async () => undefined),
    };
    const provider = new TenantAwareSofiaLlmProvider({ resolver: tenantResolver, fetch: fetcher });

    await expect(provider.generate(input)).resolves.toMatchObject({ provider: 'deepseek', model: 'deepseek-flash', text: 'Resposta BYOK' });
    expect(fetcher).toHaveBeenCalledWith('https://api.deepseek.com/chat/completions', expect.objectContaining({
      headers: expect.objectContaining({ authorization: 'Bearer tenant-provider-secret-key' }),
    }));
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)) as { model?: string };
    expect(body.model).toBe('deepseek-flash');
  });

  it('tries DeepSeek first and Ollama Cloud as the alternative (D22)', async () => {
    const order: string[] = [];
    const tenantResolver: TenantSofiaLlmCredentialResolver = {
      resolveCredential: vi.fn(async (_resolvedScope, providerId) => {
        order.push(`key:${providerId}`);
        return undefined;
      }),
      resolveCredentialSet: vi.fn(async (_resolvedScope, providerId) => {
        order.push(`set:${providerId}`);
        return undefined;
      }),
    };
    const provider = new TenantAwareSofiaLlmProvider({ resolver: tenantResolver });

    await expect(provider.generate(input)).resolves.toEqual({ provider: 'disabled', text: '' });
    expect(order.indexOf('set:deepseek')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('set:ollama_cloud')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('set:deepseek')).toBeLessThan(order.indexOf('set:ollama_cloud'));
    expect(new Set(order.map((entry) => entry.split(':')[1]))).toEqual(new Set(['deepseek', 'ollama_cloud']));
  });

  it('switches to Ollama Cloud when the connected DeepSeek really fails (D22)', async () => {
    const deepseekFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('upstream unavailable', { status: 503 }));
    const ollamaFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      message: { content: 'Resposta do Ollama Cloud' },
    }), { status: 200 }));
    const auditOperation = vi.fn(async () => undefined);
    const tenantResolver: TenantSofiaLlmCredentialResolver = {
      resolveCredential: vi.fn(async (_resolvedScope, providerId) => providerId === 'deepseek'
        ? { apiKey: 'tenant-deepseek-key' }
        : undefined),
      resolveCredentialSet: vi.fn(async (_resolvedScope, providerId) => providerId === 'ollama_cloud'
        ? { credentials: { model: 'gpt-oss:120b', bearerToken: 'tenant-ollama-token-value' }, baseUrl: 'https://ollama.com' }
        : undefined),
    };
    const provider = new TenantAwareSofiaLlmProvider({
      resolver: tenantResolver,
      fetch: deepseekFetch,
      safeOllamaFetchFactory: () => ollamaFetch,
      auditOperation,
    });

    await expect(provider.generate(input)).resolves.toMatchObject({ provider: 'ollama_cloud', text: 'Resposta do Ollama Cloud' });
    expect(deepseekFetch).toHaveBeenCalledTimes(1);
    expect(deepseekFetch).toHaveBeenCalledWith('https://api.deepseek.com/chat/completions', expect.anything());
    expect(ollamaFetch).toHaveBeenCalledTimes(1);
    expect(auditOperation.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ['deepseek', 'failure'],
      ['ollama_cloud', 'success'],
    ]);
  });

  it('uses the credential belonging to the requested tenant and company', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'Resposta DeepSeek' } }],
    }), { status: 200 }));
    const provider = new TenantAwareSofiaLlmProvider({
      resolver: resolver({ deepseek: 'tenant-secret-key' }),
      providerOrder: ['deepseek'],
      fetch: fetcher,
    });

    await expect(provider.generate(input)).resolves.toMatchObject({
      provider: 'deepseek',
      text: 'Resposta DeepSeek',
    });
    expect(fetcher).toHaveBeenCalledWith(
      'https://api.deepseek.com/chat/completions',
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: 'Bearer tenant-secret-key',
        }),
      }),
    );
  });

  it('falls back to the managed provider when the company has no BYOK connection', async () => {
    const fallback: SofiaLlmProvider = {
      generate: vi.fn(async () => ({
        provider: 'openai' as const,
        model: 'managed-model',
        text: 'Resposta gerenciada',
      })),
    };
    const provider = new TenantAwareSofiaLlmProvider({
      resolver: resolver(),
      fallback,
    });

    await expect(provider.generate(input)).resolves.toEqual({
      provider: 'openai',
      model: 'managed-model',
      text: 'Resposta gerenciada',
    });
    expect(fallback.generate).toHaveBeenCalledWith(input);
  });

  it('does not consume the managed provider when a connected BYOK provider rejects the request', async () => {
    const fallback: SofiaLlmProvider = {
      generate: vi.fn(async () => ({
        provider: 'openai' as const,
        text: 'Fallback resiliente',
      })),
    };
    const provider = new TenantAwareSofiaLlmProvider({
      resolver: resolver({ deepseek: 'tenant-deepseek-key' }),
      fallback,
      providerOrder: ['deepseek'],
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 401 })),
    });

    await expect(provider.generate(input)).rejects.toThrow('connected tenant AI providers failed');
    expect(fallback.generate).not.toHaveBeenCalled();
  });

  it('keeps the managed provider available when the tenant vault cannot be read', async () => {
    const fallback: SofiaLlmProvider = {
      generate: vi.fn(async () => ({
        provider: 'openai' as const,
        text: 'Fallback após falha do cofre',
      })),
    };
    const tenantResolver: TenantSofiaLlmCredentialResolver = {
      resolveCredential: vi.fn(async () => {
        throw new Error('vault unavailable');
      }),
    };
    const provider = new TenantAwareSofiaLlmProvider({
      resolver: tenantResolver,
      fallback,
      providerOrder: ['deepseek'],
    });

    await expect(provider.generate(input)).resolves.toMatchObject({
      provider: 'openai',
      text: 'Fallback após falha do cofre',
    });
  });

  it('supports a tenant Ollama Cloud connection with an explicit model and base URL', async () => {
    const tenantResolver: TenantSofiaLlmCredentialResolver = {
      resolveCredential: vi.fn(async () => undefined),
      resolveCredentialSet: vi.fn(async (resolvedScope, providerId) => {
        expect(resolvedScope).toEqual(scope);
        return providerId === 'ollama_cloud'
          ? {
            credentials: {
              model: 'gpt-oss:120b',
              bearerToken: 'tenant-ollama-token-value',
            },
            baseUrl: 'https://ollama.com',
          }
          : undefined;
      }),
    };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      message: { content: 'Resposta local' },
    }), { status: 200 }));
    const provider = new TenantAwareSofiaLlmProvider({
      resolver: tenantResolver,
      providerOrder: ['ollama_cloud'],
      safeOllamaFetchFactory: () => fetcher,
    });

    // O registro de uso e a observabilidade distinguem o Ollama Cloud do Ollama próprio.
    await expect(provider.generate(input)).resolves.toMatchObject({
      provider: 'ollama_cloud',
      model: 'gpt-oss:120b',
      text: 'Resposta local',
    });
    expect(fetcher).toHaveBeenCalledWith(
      'https://ollama.com/api/chat',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('never resolves tenant credentials when company scope is absent', async () => {
    const tenantResolver = resolver({ deepseek: 'must-not-be-read' });
    const provider = new TenantAwareSofiaLlmProvider({ resolver: tenantResolver });

    await expect(provider.generate({
      tenantId: scope.tenantId,
      messages: input.messages,
    })).resolves.toEqual({ provider: 'disabled', text: '' });
    expect(tenantResolver.resolveCredential).not.toHaveBeenCalled();
  });

  it('limits concurrent tenant AI calls per tenant and company without opening a fifth request', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetcher = vi.fn<typeof fetch>(async () => {
      await pending;
      return new Response(JSON.stringify({
        message: { content: 'Resposta local' },
      }), { status: 200 });
    });
    const tenantResolver: TenantSofiaLlmCredentialResolver = {
      resolveCredential: vi.fn(async () => undefined),
      resolveCredentialSet: vi.fn(async () => ({
        credentials: {
          model: 'llama3.2:latest',
          bearerToken: 'tenant-ollama-token-value',
        },
        baseUrl: 'https://ollama.example.com',
      })),
    };
    const provider = new TenantAwareSofiaLlmProvider({
      resolver: tenantResolver,
      providerOrder: ['ollama_cloud'],
      safeOllamaFetchFactory: () => fetcher,
    });

    const running = Array.from({ length: 4 }, () => provider.generate(input));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(4));
    await expect(provider.generate(input)).rejects.toMatchObject({
      code: 'TENANT_AI_CONCURRENCY_LIMIT',
      statusCode: 429,
    });
    expect(fetcher).toHaveBeenCalledTimes(4);
    release();
    await expect(Promise.all(running)).resolves.toHaveLength(4);
  });

  it('uses the distributed limiter and audits tenant AI without exposing content', async () => {
    const release = vi.fn(async () => undefined);
    const acquire = vi.fn(async () => release);
    const auditOperation = vi.fn(async () => undefined);
    const provider = new TenantAwareSofiaLlmProvider({
      resolver: resolver({ deepseek: 'tenant-secret-key' }),
      providerOrder: ['deepseek'],
      concurrencyLimiter: { acquire },
      auditOperation,
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
        choices: [{ message: { content: 'Resposta auditada' } }],
      }), { status: 200 })),
    });

    await expect(provider.generate(input)).resolves.toMatchObject({
      provider: 'deepseek',
      text: 'Resposta auditada',
    });
    expect(acquire).toHaveBeenCalledWith(scope);
    expect(release).toHaveBeenCalledOnce();
    expect(auditOperation).toHaveBeenCalledWith(scope, 'deepseek', 'success', undefined);
    expect(JSON.stringify(auditOperation.mock.calls)).not.toContain('Resposta auditada');
  });
});
