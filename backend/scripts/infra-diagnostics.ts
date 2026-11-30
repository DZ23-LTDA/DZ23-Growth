import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { EvolutionInstanceClient } from '../api/src/whatsapp/evolution-instance.client.js';

type DiagnosticIssue = {
  code: string;
  target: string;
  message: string;
};

type InfraDiagnosticsResult = {
  ok: boolean;
  checkedAt: string;
  mode: 'live' | 'config-only';
  sofia: {
    enterpriseEnabled: boolean;
    llmProvider: string;
    nativePipeline: 'available';
    multimodal: {
      text: {
        provider: 'native-text';
        ready: true;
      };
      mediaStorage: {
        configured: boolean;
        requiredEnv: string[];
      };
      metaMediaFetch: {
        credentialConfigured: boolean;
        requiredEnv: string[];
      };
    };
  };
  ollama: {
    configured: boolean;
    urlConfigured: boolean;
    model?: string;
    modelConfigured: boolean;
    live?: {
      ok: boolean;
      latencyMs: number;
      tagsOk?: boolean;
      modelAvailable?: boolean;
      generationOk?: boolean;
      errorCode?: string;
    };
  };
  evolution: {
    scope: 'default-fallback';
    configured: boolean;
    apiUrlConfigured: boolean;
    apiKeyConfigured: boolean;
    instanceConfigured: boolean;
    connection?: {
      state: 'open' | 'connecting' | 'close' | 'unknown';
      ok: boolean;
      errorCode?: string;
    };
  };
  warnings: DiagnosticIssue[];
  issues: DiagnosticIssue[];
};

type RunOptions = {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  live?: boolean;
  fetchImpl?: typeof fetch;
};

function isSet(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function issue(code: string, target: string, message: string): DiagnosticIssue {
  return { code, target, message };
}

function sanitizeCode(error: unknown, fallback: string): string {
  if (error instanceof Error && error.name === 'AbortError') {
    return 'TIMEOUT';
  }

  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code?: unknown }).code ?? '').trim();
    if (/^[A-Z0-9_:-]{2,80}$/u.test(code)) return code;
  }

  return fallback;
}

function configuredEvolutionUrl(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.EVOLUTION_URL ?? env.EVOLUTION_API_URL;
  return isSet(value) ? value.trim() : undefined;
}

function configuredOllamaUrl(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.OLLAMA_URL ?? env.OLLAMA_BASE_URL;
  return isSet(value) ? value.trim().replace(/\/+$/u, '') : undefined;
}

function configuredCredential(env: NodeJS.ProcessEnv, name: string): boolean {
  return isSet(env[name]);
}

function buildSofiaMultimodalInventory(env: NodeJS.ProcessEnv): InfraDiagnosticsResult['sofia']['multimodal'] {
  return {
    text: {
      provider: 'native-text',
      ready: true,
    },
    mediaStorage: {
      configured: ['STORAGE_PROVIDER', 'MINIO_ENDPOINT', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY', 'MINIO_BUCKET_DZ23_STORAGE']
        .every((name) => configuredCredential(env, name)),
      requiredEnv: ['STORAGE_PROVIDER', 'MINIO_ENDPOINT', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY', 'MINIO_BUCKET_DZ23_STORAGE'],
    },
    metaMediaFetch: {
      credentialConfigured: configuredCredential(env, 'WHATSAPP_ACCESS_TOKEN'),
      requiredEnv: ['WHATSAPP_ACCESS_TOKEN'],
    },
  };
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function checkOllama(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  live: boolean,
): Promise<InfraDiagnosticsResult['ollama']> {
  const baseUrl = configuredOllamaUrl(env);
  // SOFIA_LLM_MODEL é o modelo do DeepSeek; o Ollama próprio usa só o OLLAMA_MODEL (F0-B6).
  const model = env.OLLAMA_MODEL?.trim() || undefined;
  const result: InfraDiagnosticsResult['ollama'] = {
    configured: Boolean(baseUrl && model),
    urlConfigured: Boolean(baseUrl),
    ...(model ? { model } : {}),
    modelConfigured: Boolean(model),
  };

  if (!live || !baseUrl) {
    return result;
  }

  const startedAt = Date.now();
  try {
    const tags = await fetchWithTimeout(fetchImpl, `${baseUrl}/api/tags`, { method: 'GET' }, 5_000);
    if (!tags.ok) {
      result.live = {
        ok: false,
        latencyMs: Date.now() - startedAt,
        tagsOk: false,
        errorCode: 'OLLAMA_TAGS_UNAVAILABLE',
      };
      return result;
    }

    if (!model) {
      result.live = {
        ok: false,
        latencyMs: Date.now() - startedAt,
        tagsOk: true,
        modelAvailable: false,
        errorCode: 'OLLAMA_MODEL_NOT_CONFIGURED',
      };
      return result;
    }

    const tagsPayload = await tags.json() as { models?: Array<{ name?: unknown; model?: unknown }> };
    const modelAvailable = tagsPayload.models?.some((item) => item.name === model || item.model === model) ?? false;
    if (!modelAvailable) {
      result.live = {
        ok: false,
        latencyMs: Date.now() - startedAt,
        tagsOk: true,
        modelAvailable: false,
        errorCode: 'OLLAMA_MODEL_NOT_FOUND',
      };
      return result;
    }

    const chat = await fetchWithTimeout(fetchImpl, `${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [{ role: 'user', content: 'Responda somente OK.' }],
        options: { temperature: 0, num_predict: 8 },
      }),
    }, Number(env.OLLAMA_TIMEOUT_MS ?? 12_000));

    result.live = {
      ok: chat.ok,
      latencyMs: Date.now() - startedAt,
      tagsOk: true,
      modelAvailable: true,
      generationOk: chat.ok,
      ...(chat.ok ? {} : { errorCode: 'OLLAMA_CHAT_UNAVAILABLE' }),
    };
  } catch (error) {
    result.live = {
      ok: false,
      latencyMs: Date.now() - startedAt,
      errorCode: sanitizeCode(error, 'OLLAMA_UNAVAILABLE'),
    };
  }

  return result;
}

async function checkEvolution(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  live: boolean,
): Promise<InfraDiagnosticsResult['evolution']> {
  const baseUrl = configuredEvolutionUrl(env);
  const apiKey = env.EVOLUTION_API_KEY?.trim();
  const instance = env.EVOLUTION_INSTANCE_DEFAULT?.trim();
  const result: InfraDiagnosticsResult['evolution'] = {
    scope: 'default-fallback',
    configured: Boolean(baseUrl && apiKey && instance),
    apiUrlConfigured: Boolean(baseUrl),
    apiKeyConfigured: Boolean(apiKey),
    instanceConfigured: Boolean(instance),
  };

  if (!live || !baseUrl || !instance) {
    return result;
  }

  try {
    const client = new EvolutionInstanceClient({
      baseUrl,
      apiKey,
      requestTimeoutMs: 8_000,
      fetch: fetchImpl,
    });
    const state = await client.getConnectionState(instance);
    result.connection = {
      state,
      ok: state === 'open',
    };
  } catch (error) {
    result.connection = {
      state: 'unknown',
      ok: false,
      errorCode: sanitizeCode(error, 'EVOLUTION_STATUS_UNAVAILABLE'),
    };
  }

  return result;
}

export async function runInfraDiagnostics(options: RunOptions = {}): Promise<InfraDiagnosticsResult> {
  const env = options.env ?? process.env;
  const live = options.live ?? true;
  const fetchImpl = options.fetchImpl ?? fetch;
  const warnings: DiagnosticIssue[] = [];
  const issues: DiagnosticIssue[] = [];
  const ollama = await checkOllama(env, fetchImpl, live);
  const evolution = await checkEvolution(env, fetchImpl, live);

  if (!ollama.configured) {
    warnings.push(issue('OLLAMA_NOT_CONFIGURED', 'OLLAMA_URL|OLLAMA_BASE_URL|OLLAMA_MODEL', 'Ollama requires OLLAMA_URL or OLLAMA_BASE_URL plus OLLAMA_MODEL; Sofia will use another configured LLM provider or fail closed.'));
  } else if (ollama.live && !ollama.live.ok) {
    warnings.push(issue('OLLAMA_UNAVAILABLE', 'OLLAMA_URL|OLLAMA_BASE_URL', 'Ollama did not answer the live diagnostic.'));
  }

  if (!evolution.configured) {
    warnings.push(issue('EVOLUTION_NOT_FULLY_CONFIGURED', 'EVOLUTION_*', 'Evolution requires URL, API key and default instance before outbound delivery can work.'));
  } else if (evolution.connection && evolution.connection.state !== 'open') {
    warnings.push(issue(
      'EVOLUTION_DEFAULT_FALLBACK_NOT_OPEN',
      'EVOLUTION_INSTANCE_DEFAULT',
      'The legacy default fallback instance is not open. Tenant-managed instances are independent and must be checked through the company WhatsApp connection state.',
    ));
  }

  return {
    ok: issues.length === 0,
    checkedAt: (options.now ?? new Date()).toISOString(),
    mode: live ? 'live' : 'config-only',
    sofia: {
      enterpriseEnabled: env.SOFIA_ENTERPRISE_ENABLED !== 'false',
      llmProvider: env.SOFIA_LLM_PROVIDER?.trim() || 'auto',
      nativePipeline: 'available',
      multimodal: buildSofiaMultimodalInventory(env),
    },
    ollama,
    evolution,
    warnings,
    issues,
  };
}

export function formatInfraDiagnostics(result: InfraDiagnosticsResult): string {
  return JSON.stringify(result, null, 2);
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  const strict = process.argv.includes('--strict');
  const live = !process.argv.includes('--no-live');
  const result = await runInfraDiagnostics({ live });
  const output = formatInfraDiagnostics(result);
  if (result.ok && (!strict || result.warnings.length === 0)) {
    console.log(output);
  } else {
    console.error(output);
    process.exit(1);
  }
}
