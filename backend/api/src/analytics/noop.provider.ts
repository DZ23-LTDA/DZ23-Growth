import type { AnalyticsProvider } from './analytics.types.js';

/**
 * Usado quando não há configuração de analytics: desenvolvimento, testes e
 * qualquer ambiente sem PostHog provisionado. Não faz rede.
 */
export class NoopAnalyticsProvider implements AnalyticsProvider {
  readonly providerName = 'noop';

  async deliver(): Promise<void> {
    // Intencionalmente vazio.
  }
}
