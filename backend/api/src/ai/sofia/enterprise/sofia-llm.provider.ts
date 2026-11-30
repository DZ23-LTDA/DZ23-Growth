import type {
  SofiaLlmGenerateInput,
  SofiaLlmGenerateResult,
  SofiaLlmProvider,
} from './sofia-enterprise.types.js';

export type SofiaLlmProviderName = SofiaLlmGenerateResult['provider'];

// D22: o único provedor de API compatível com a da OpenAI que a Sofia usa é o DeepSeek.
export type OpenAiCompatibleSofiaLlmProviderId = 'deepseek';

export type OpenAiCompatibleSofiaLlmProviderOptions = {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  provider?: OpenAiCompatibleSofiaLlmProviderId;
  fetch?: typeof fetch;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
};

export type OllamaSofiaLlmProviderOptions = {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** 'ollama_cloud' para a API gerenciada (ollama.com); 'ollama' para o Ollama próprio. */
  providerName?: 'ollama' | 'ollama_cloud';
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export type FallbackSofiaLlmProviderOptions = {
  providers: SofiaLlmProvider[];
};

type OpenAiChatResponse = {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number };
};

type OllamaChatResponse = {
  message?: {
    content?: string;
  };
  response?: string;
  prompt_eval_count?: number;
  eval_count?: number;
};

const DEFAULT_PROVIDER_TIMEOUT_MS = 12000;
export const DEEPSEEK_DEFAULT_BASE_URL = 'https://api.deepseek.com/v1';
export const DEEPSEEK_DEFAULT_MODEL = 'deepseek-flash';

export class OpenAiCompatibleSofiaLlmProvider implements SofiaLlmProvider {
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly provider: OpenAiCompatibleSofiaLlmProviderId;
  private readonly timeoutMs: number;

  constructor(private readonly options: OpenAiCompatibleSofiaLlmProviderOptions) {
    this.provider = options.provider ?? 'deepseek';
    this.model = options.model ?? DEEPSEEK_DEFAULT_MODEL;
    this.baseUrl = options.baseUrl ?? DEEPSEEK_DEFAULT_BASE_URL;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  }

  async generate(input: SofiaLlmGenerateInput): Promise<SofiaLlmGenerateResult> {
    if (!this.options.apiKey) {
      return {
        provider: 'disabled',
        text: '',
      };
    }

    const response = await fetchWithTimeout(this.fetchImpl, `${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        'content-type': 'application/json',
        ...(this.options.extraHeaders ?? {}),
      },
      body: JSON.stringify({
        model: this.model,
        messages: input.messages,
        temperature: input.temperature ?? 0.2,
        max_tokens: input.maxTokens ?? 600,
        ...(input.responseFormat === 'json' ? { response_format: { type: 'json_object' } } : {}),
      }),
    }, this.timeoutMs);

    if (!response.ok) {
      throw new SofiaLlmProviderError('SOFIA_LLM_REQUEST_FAILED', 'Sofia LLM request failed.');
    }

    const payload = await response.json() as OpenAiChatResponse;
    const text = payload.choices?.[0]?.message?.content?.trim();
    if (!text) {
      throw new SofiaLlmProviderError('SOFIA_LLM_EMPTY_RESPONSE', 'Sofia LLM response was empty.');
    }

    return {
      provider: this.provider,
      model: this.model,
      text,
      ...usageFields(payload.usage?.prompt_tokens, payload.usage?.completion_tokens, payload.usage?.total_tokens, payload.usage?.cost),
    };
  }
}

export class OllamaSofiaLlmProvider implements SofiaLlmProvider {
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: OllamaSofiaLlmProviderOptions) {
    this.model = options.model;
    this.baseUrl = options.baseUrl.replace(/\/+$/u, '');
    this.timeoutMs = options.timeoutMs ?? 12000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async generate(input: SofiaLlmGenerateInput): Promise<SofiaLlmGenerateResult> {
    const messages = input.messages.map((message) => ({
      ...message,
      content: message.content.slice(0, 64_000),
    }));
    if (Buffer.byteLength(JSON.stringify(messages), 'utf8') > 512 * 1024) {
      throw new SofiaLlmProviderError(
        'SOFIA_LLM_REQUEST_TOO_LARGE',
        'Sofia LLM request exceeded the allowed size.',
      );
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: this.model,
          stream: false,
          messages,
          ...(input.responseFormat === 'json' ? { format: 'json' } : {}),
          options: {
            temperature: input.temperature ?? 0.2,
            num_predict: Math.min(Math.max(input.maxTokens ?? 600, 1), 4096),
          },
        }),
      });

      if (!response.ok) {
        throw new SofiaLlmProviderError('SOFIA_LLM_REQUEST_FAILED', 'Sofia LLM request failed.');
      }

      const payload = await response.json() as OllamaChatResponse;
      const rawText = typeof payload.message?.content === 'string'
        ? payload.message.content
        : typeof payload.response === 'string'
          ? payload.response
          : '';
      const text = rawText.trim();
      if (!text) {
        throw new SofiaLlmProviderError('SOFIA_LLM_EMPTY_RESPONSE', 'Sofia LLM response was empty.');
      }
      if (Buffer.byteLength(text, 'utf8') > 64 * 1024) {
        throw new SofiaLlmProviderError(
          'SOFIA_LLM_RESPONSE_TOO_LARGE',
          'Sofia LLM response exceeded the allowed size.',
        );
      }

      return {
        provider: this.options.providerName ?? 'ollama',
        model: this.model,
        text,
        ...usageFields(payload.prompt_eval_count, payload.eval_count),
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

export class FallbackSofiaLlmProvider implements SofiaLlmProvider {
  constructor(private readonly options: FallbackSofiaLlmProviderOptions) {}

  async generate(input: SofiaLlmGenerateInput): Promise<SofiaLlmGenerateResult> {
    let lastError: unknown;

    for (const provider of this.options.providers) {
      try {
        const result = await provider.generate(input);
        if (result.provider !== 'disabled' && result.text.trim()) {
          return result;
        }
      } catch (error) {
        lastError = error;
      }
    }

    if (lastError instanceof SofiaLlmProviderError) {
      throw lastError;
    }

    throw new SofiaLlmProviderError('SOFIA_LLM_FALLBACK_EXHAUSTED', 'Sofia LLM request failed.');
  }
}

export class SofiaLlmProviderError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'SofiaLlmProviderError';
  }
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetchImpl(input, {
      ...init,
      signal: controller.signal,
    });
  } catch (error) {
    if (isAbortError(error)) {
      throw new SofiaLlmProviderError('SOFIA_LLM_REQUEST_TIMEOUT', 'Sofia LLM request timed out.');
    }

    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function normalizeUsage(input?: number, output?: number, total?: number, costUsd?: number): NonNullable<SofiaLlmGenerateResult['usage']> | undefined {
  const valid = (value: number | undefined): value is number => Number.isFinite(value) && value! >= 0;
  const normalized = {
    ...(valid(input) ? { inputTokens: Math.trunc(input) } : {}),
    ...(valid(output) ? { outputTokens: Math.trunc(output) } : {}),
    ...(valid(total) ? { totalTokens: Math.trunc(total) } : valid(input) || valid(output) ? { totalTokens: Math.trunc((input ?? 0) + (output ?? 0)) } : {}),
    ...(valid(costUsd) ? { reportedCostUsdMicros: Math.round(costUsd * 1_000_000) } : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function usageFields(input?: number, output?: number, total?: number, costUsd?: number): Pick<SofiaLlmGenerateResult, 'usage'> {
  const usage = normalizeUsage(input, output, total, costUsd);
  return usage ? { usage } : {};
}
