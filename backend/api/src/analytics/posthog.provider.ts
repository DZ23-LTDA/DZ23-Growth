import type { AnalyticsDelivery, AnalyticsProvider } from './analytics.types.js';

export type PostHogProviderOptions = {
  /**
   * Chave de INGESTÃO do projeto (`phc_…`). É pública por natureza — é ela que
   * um SDK de navegador carregaria. Não é credencial administrativa e não dá
   * acesso de leitura ao projeto. Mesmo assim nunca é registrada em log.
   */
  ingestionKey: string;
  host: string;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
};

const DEFAULT_TIMEOUT_MS = 2_500;

/**
 * Fala com a API `/batch/` do PostHog por HTTP direto.
 *
 * Sem SDK: o `posthog-node` traz fila, retry e timers próprios que duplicariam
 * o que o AnalyticsService já faz, e o contrato de `/batch/` é estável.
 */
export class PostHogAnalyticsProvider implements AnalyticsProvider {
  readonly providerName = 'posthog';

  private readonly ingestionKey: string;
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: PostHogProviderOptions) {
    this.ingestionKey = options.ingestionKey;
    this.endpoint = `${options.host.replace(/\/+$/, '')}/batch/`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async deliver(batch: readonly AnalyticsDelivery[]): Promise<void> {
    if (batch.length === 0) {
      return;
    }

    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        api_key: this.ingestionKey,
        batch: batch.map((delivery) => ({
          event: delivery.name,
          timestamp: delivery.occurredAt.toISOString(),
          properties: {
            ...delivery.properties,
            distinct_id: delivery.distinctId,
            // Deduplicação nativa do PostHog: reentrega de webhook com o mesmo
            // fato de negócio não conta duas vezes.
            $insert_id: delivery.dedupeKey,
            $lib: 'dz23-server',
          },
        })),
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      // A mensagem carrega status, nunca corpo — resposta de erro pode ecoar o payload.
      throw new Error(`PostHog ingestion responded ${response.status}`);
    }
  }

  /**
   * Verifica se a credencial corresponde a um projeto vivo.
   *
   * Existe porque `/batch/` responde 200 `{"status":"Ok"}` até para uma chave
   * completamente inválida — verificado empiricamente contra o us.i.posthog.com.
   * Um 200 da ingestão, portanto, não prova nada. Já `/decide/` autentica: chave
   * inválida devolve 401. É a única checagem de credencial que se sustenta sem
   * uma chave pessoal de leitura.
   */
  async verifyCredential(): Promise<{ valid: boolean; status: number }> {
    const response = await this.fetchImpl(`${this.endpoint.replace(/\/batch\/$/, '')}/decide/?v=3`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: this.ingestionKey, distinct_id: 'dz23_credential_probe' }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    return { valid: response.ok, status: response.status };
  }
}

/** `phc_` é o prefixo das chaves de ingestão. Qualquer outro sinaliza chave trocada. */
export function looksLikeIngestionKey(key: string): boolean {
  return key.startsWith('phc_');
}
