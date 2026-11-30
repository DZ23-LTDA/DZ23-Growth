import { createHash } from 'node:crypto';

import { BoundedRotationVerifierAdapter, hashRotationVerifierAccount } from './rotation-verifier.runtime.js';

import type { RotationVerifierContext, RotationVerifierProbeEvidence } from './rotation-verifier.contracts.js';

// D22: as chaves de IA da plataforma são a do DeepSeek e a do Ollama Cloud (OLLAMA_API_KEY, lida
// pela fábrica da Sofia em OLLAMA_CLOUD_URL). O Ollama próprio (OLLAMA_URL) não usa chave.
export const aiProviderSecretKeys = [
  'DEEPSEEK_API_KEY',
  'OLLAMA_API_KEY',
] as const;

export type AiProviderSecretKey = typeof aiProviderSecretKeys[number];

type ProbeDefinition = {
  url: string;
  headers: (key: string) => Record<string, string>;
};

const probes: Record<AiProviderSecretKey, ProbeDefinition> = {
  DEEPSEEK_API_KEY: bearerProbe('https://api.deepseek.com/models'),
  // URL fixa: a sonda nunca segue um endereço vindo da configuração.
  OLLAMA_API_KEY: bearerProbe('https://ollama.com/api/tags'),
};

export class AiProvidersRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'ai-providers-runtime';
  readonly scope = 'ai-providers' as const;
  readonly componentKeys: readonly AiProviderSecretKey[];
  readonly providerAccountHash: string;
  private readonly credentials: ReadonlyMap<AiProviderSecretKey, string>;

  constructor(env: Readonly<Record<string, string | undefined>>, private readonly fetcher: typeof fetch = fetch) {
    super();
    const configured = aiProviderSecretKeys.flatMap((key) => {
      const value = env[key]?.trim();
      if (!value) return [];
      if (!/^\S{8,4096}$/u.test(value)) throw new Error(`AI_PROVIDER_CREDENTIAL_INVALID_${key}`);
      return [[key, value] as const];
    });
    if (configured.length === 0) throw new Error('AI_PROVIDER_CREDENTIALS_REQUIRED');
    this.componentKeys = configured.map(([key]) => key);
    this.credentials = new Map(configured);
    this.providerAccountHash = hashRotationVerifierAccount(`ai-providers:${this.componentKeys.join(',')}`);
  }

  protected async probe(signal: AbortSignal, _context: RotationVerifierContext): Promise<RotationVerifierProbeEvidence> {
    const evidence = await Promise.all(this.componentKeys.map(async (componentKey) => {
      const definition = probes[componentKey];
      const credential = this.credentials.get(componentKey);
      if (!credential) throw new Error('AI_PROVIDER_CREDENTIAL_BINDING_MISSING');
      const response = await this.fetcher(definition.url, {
        method: 'GET',
        headers: { ...definition.headers(credential), accept: 'application/json' },
        redirect: 'error',
        signal,
      });
      if (!response.ok) throw new Error(`AI_PROVIDER_PROBE_REJECTED_${componentKey}`);
      const raw = await boundedResponse(response);
      return {
        componentKey,
        status: response.status,
        bodySha256: createHash('sha256').update(raw).digest('hex'),
      };
    }));
    return {
      code: 'AI_PROVIDER_CREDENTIALS_VERIFIED',
      evidenceMaterialHash: createHash('sha256').update(JSON.stringify(evidence)).digest('hex'),
    };
  }
}

function bearerProbe(url: string): ProbeDefinition {
  return { url, headers: (key) => ({ authorization: `Bearer ${key}` }) };
}

async function boundedResponse(response: Response): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > 65_536) throw new Error('AI_PROVIDER_RESPONSE_TOO_LARGE');
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!contentType.includes('application/json')) throw new Error('AI_PROVIDER_RESPONSE_INVALID');
  const raw = await response.text();
  if (Buffer.byteLength(raw, 'utf8') > 65_536) throw new Error('AI_PROVIDER_RESPONSE_TOO_LARGE');
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') throw new Error('AI_PROVIDER_RESPONSE_INVALID');
  return raw;
}
