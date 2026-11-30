import type { ConfigService } from '../config/config.service.js';

import { AnalyticsService, type AnalyticsLogger } from './analytics.service.js';
import { NoopAnalyticsProvider } from './noop.provider.js';
import { PostHogAnalyticsProvider, looksLikeIngestionKey } from './posthog.provider.js';

export type AnalyticsSetup = {
  service: AnalyticsService;
  /** Para diagnóstico e para o teste de fumaça. Nunca contém a chave. */
  status:
    | { configured: true; provider: 'posthog'; host: string }
    | { configured: false; provider: 'noop'; reasonCode: string };
};

/**
 * Escolhe o provider a partir da configuração já provisionada.
 *
 * Ausência de configuração não é erro: sobe com o provider noop e o produto
 * roda igual. Analytics nunca é pré-requisito de boot.
 */
export function createAnalytics(config: ConfigService, logger?: AnalyticsLogger): AnalyticsSetup {
  const ingestionKey = config.get('POSTHOG_KEY');
  const host = config.get('POSTHOG_HOST');

  if (!ingestionKey || !host) {
    return {
      service: new AnalyticsService({ provider: new NoopAnalyticsProvider(), ...(logger ? { logger } : {}) }),
      status: { configured: false, provider: 'noop', reasonCode: 'ANALYTICS_NOT_CONFIGURED' },
    };
  }

  if (!looksLikeIngestionKey(ingestionKey)) {
    // Chave que não é de ingestão provavelmente é credencial administrativa
    // colada no lugar errado. Não mandamos nada e não imprimimos o valor.
    logger?.warn(
      { provider: 'posthog' },
      'POSTHOG_KEY is not a project ingestion key (phc_) — analytics stays disabled',
    );
    return {
      service: new AnalyticsService({ provider: new NoopAnalyticsProvider(), ...(logger ? { logger } : {}) }),
      status: { configured: false, provider: 'noop', reasonCode: 'ANALYTICS_KEY_NOT_INGESTION' },
    };
  }

  return {
    service: new AnalyticsService({
      provider: new PostHogAnalyticsProvider({ ingestionKey, host }),
      ...(logger ? { logger } : {}),
    }),
    status: { configured: true, provider: 'posthog', host },
  };
}
