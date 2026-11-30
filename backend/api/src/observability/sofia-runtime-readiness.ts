import type { ConfigService } from '../config/config.service.js';

// F0-B5b (D22): a Sofia da v1 tem só texto (DeepSeek/Ollama) e a base de conhecimento (RAG).
export type SofiaRuntimeCapabilityId = 'llm' | 'rag';
export type SofiaRuntimeCapabilityStatus = 'operational' | 'configured' | 'unavailable' | 'disabled';

export type SofiaLlmProviderId = 'deepseek' | 'ollama_cloud' | 'ollama';

export type SofiaLlmProviderReadiness = {
  id: SofiaLlmProviderId;
  configured: boolean;
  healthy: boolean | null;
  latencyMs: number | null;
  verified: boolean;
};

export type SofiaRuntimeReadiness = {
  checkedAt: string;
  enterpriseEnabled: boolean;
  brain: {
    name: 'Cerebrosofia';
    architecture: 'native';
    /**
     * `verified` diz se alguma sonda confirmou o estado. DeepSeek e Ollama Cloud não têm sonda:
     * configurados, aparecem como "configurado, não verificado" (healthy null, sem latência).
     */
    llm: {
      configured: boolean;
      healthy: boolean | null;
      latencyMs: number | null;
      verified: boolean;
      providers: SofiaLlmProviderReadiness[];
    };
    rag: {
      configured: boolean;
      healthy: boolean | null;
      latencyMs: number | null;
      /**
       * Set only when the embedding model produces MORE dimensions than the
       * collection holds. The provider then truncates, silently discarding part
       * of every vector. Producing fewer is padded with zeros, which preserves
       * cosine similarity between padded vectors and is not a fault.
       */
      vectorTruncation?: { configured: number; model: number };
    };
  };
  capabilities: Array<{
    id: SofiaRuntimeCapabilityId;
    providers: string[];
    status: SofiaRuntimeCapabilityStatus;
  }>;
};

export async function resolveSofiaRuntimeReadiness(
  config: ConfigService,
  fetchImpl: typeof fetch = fetch,
): Promise<SofiaRuntimeReadiness> {
  const enterpriseEnabled = config.get('SOFIA_ENTERPRISE_ENABLED');
  const [ollama, qdrant, embeddingDimension] = await Promise.all([
    probeHttpRuntime(config.get('OLLAMA_URL'), '/api/tags', fetchImpl),
    probeHttpRuntime(config.get('QDRANT_INTERNAL_URL') ?? config.get('QDRANT_URL'), '/healthz', fetchImpl, config.get('QDRANT_API_KEY')),
    probeEmbeddingDimension(config, fetchImpl),
  ]);
  const llmProviders = llmProviderOrder(config);
  // Só o Ollama próprio (OLLAMA_URL) tem sonda. DeepSeek e Ollama Cloud, sem sonda, ficam como
  // "configurado, não verificado": o painel não afirma saúde que não verificou.
  const providerReadiness: SofiaLlmProviderReadiness[] = llmProviders.map((id) => id === 'ollama'
    ? { id, configured: true, healthy: ollama.healthy, latencyMs: ollama.latencyMs, verified: ollama.healthy !== null }
    : { id, configured: true, healthy: null, latencyMs: null, verified: false });
  const verifiedHealthy = providerReadiness.find((provider) => provider.verified && provider.healthy === true);
  const llmOperational = verifiedHealthy !== undefined;
  const llm: SofiaRuntimeReadiness['brain']['llm'] = providerReadiness.length === 0
    ? { configured: false, healthy: null, latencyMs: null, verified: false, providers: [] }
    : verifiedHealthy
      ? { configured: true, healthy: true, latencyMs: verifiedHealthy.latencyMs, verified: true, providers: providerReadiness }
      : providerReadiness.some((provider) => !provider.verified)
        // Algum provedor está só configurado: não dá para dizer que está fora do ar.
        ? { configured: true, healthy: null, latencyMs: null, verified: false, providers: providerReadiness }
        : { configured: true, healthy: false, latencyMs: ollama.latencyMs, verified: true, providers: providerReadiness };
  const ragProviders = config.get('OLLAMA_EMBEDDING_MODEL') ? ['qdrant', 'ollama-embeddings'] : ['qdrant'];
  const configuredVectorSize = config.get('QDRANT_VECTOR_SIZE');
  const vectorTruncation = embeddingDimension !== undefined && embeddingDimension > configuredVectorSize
    ? { configured: configuredVectorSize, model: embeddingDimension }
    : undefined;
  const ragOperational = qdrant.healthy === true
    && (!config.get('OLLAMA_EMBEDDING_MODEL') || ollama.healthy === true)
    && vectorTruncation === undefined;

  return {
    checkedAt: new Date().toISOString(),
    enterpriseEnabled,
    brain: {
      name: 'Cerebrosofia',
      architecture: 'native',
      llm,
      // Truncated vectors are stored and searchable, so the store stays live —
      // but every answer is computed from an amputated vector, which is a fault
      // no liveness check can see.
      rag: {
        ...qdrant,
        ...(vectorTruncation ? { healthy: false, vectorTruncation } : {}),
      },
    },
    capabilities: [
      capability('llm', enterpriseEnabled, llmProviders, llmProviders.length > 0, llmOperational),
      capability('rag', enterpriseEnabled, ragProviders, qdrant.healthy !== false, ragOperational),
    ],
  };
}

function isOllamaCloudConfigured(config: ConfigService): boolean {
  return Boolean(config.get('OLLAMA_CLOUD_URL') && config.get('OLLAMA_CLOUD_MODEL') && config.get('OLLAMA_API_KEY'));
}

function llmProviderOrder(config: ConfigService): SofiaLlmProviderId[] {
  const selected = config.get('SOFIA_LLM_PROVIDER');
  if (selected === 'disabled') return [];
  const deepseek: SofiaLlmProviderId[] = config.get('DEEPSEEK_API_KEY') ? ['deepseek'] : [];
  // Mesma ordem da fábrica: Ollama Cloud antes do Ollama próprio, cada um reportado separado.
  const ollama: SofiaLlmProviderId[] = [
    ...(isOllamaCloudConfigured(config) ? ['ollama_cloud' as const] : []),
    ...(config.get('OLLAMA_URL') && config.get('OLLAMA_MODEL') ? ['ollama' as const] : []),
  ];
  if (selected === 'deepseek') return deepseek;
  if (selected === 'ollama') return ollama;
  // D22: DeepSeek primeiro, Ollama como alternativa.
  return [...deepseek, ...ollama];
}

/**
 * Reads the embedding length the model actually produces.
 *
 * The provider resizes every vector to the configured size: it pads with zeros
 * when the model is smaller, which is harmless because cosine similarity
 * between equally padded vectors is unchanged, and it truncates when the model
 * is larger, which throws away part of the meaning of every record. Only the
 * second case is a fault, and nothing else in the system can detect it.
 */
async function probeEmbeddingDimension(
  config: ConfigService,
  fetchImpl: typeof fetch,
): Promise<number | undefined> {
  const baseUrl = config.get('OLLAMA_URL');
  const model = config.get('OLLAMA_EMBEDDING_MODEL');
  if (!baseUrl || !model) return undefined;
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/u, '')}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return undefined;
    const payload = await response.json() as { model_info?: Record<string, unknown> };
    for (const [key, value] of Object.entries(payload.model_info ?? {})) {
      if (key.endsWith('.embedding_length') && typeof value === 'number' && Number.isFinite(value)) {
        return value;
      }
    }
    return undefined;
  } catch {
    // An unknown dimension must not be reported as a mismatch.
    return undefined;
  }
}

async function probeHttpRuntime(
  baseUrl: string | undefined,
  path: string,
  fetchImpl: typeof fetch,
  apiKey?: string,
): Promise<{ configured: boolean; healthy: boolean | null; latencyMs: number | null }> {
  if (!baseUrl) return { configured: false, healthy: null, latencyMs: null };
  const startedAt = Date.now();
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/u, '')}${path}`, {
      method: 'GET',
      headers: { accept: 'application/json', ...(apiKey ? { 'api-key': apiKey } : {}) },
      signal: AbortSignal.timeout(2_000),
    });
    return { configured: true, healthy: response.ok, latencyMs: Date.now() - startedAt };
  } catch {
    return { configured: true, healthy: false, latencyMs: Date.now() - startedAt };
  }
}

function capability(
  id: SofiaRuntimeCapabilityId,
  enabled: boolean,
  providers: string[],
  available: boolean,
  operational: boolean,
): SofiaRuntimeReadiness['capabilities'][number] {
  return {
    id,
    providers,
    status: !enabled ? 'disabled' : providers.length === 0 || !available ? 'unavailable' : operational ? 'operational' : 'configured',
  };
}
