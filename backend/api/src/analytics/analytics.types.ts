import type { AnalyticsEventName } from './analytics.taxonomy.js';

/**
 * Contrato de analytics visto pelo domínio.
 *
 * O domínio depende SÓ deste arquivo. Ninguém fora de `analytics/` importa o
 * provider, o SDK ou o formato de payload do PostHog. Trocar de provider é
 * escrever outra implementação de `AnalyticsProvider`.
 */

/** Quem/o que o evento descreve. Só identificadores internos — nunca e-mail, nome ou documento. */
export type AnalyticsIdentity = {
  /** UUID interno do usuário. É o `distinct_id` quando existe. */
  userId?: string | undefined;
  /** UUID interno do tenant. Vira `distinct_id` quando não há usuário (webhooks). */
  tenantId?: string | undefined;
  companyId?: string | undefined;
  /**
   * Identificador de um fluxo que ainda não tem conta — o checkout público. É
   * um id interno de transação, não um rastreador de visitante.
   */
  anonymousId?: string | undefined;
};

export type AnalyticsPropertyValue = string | number | boolean | null;

export type AnalyticsEvent = {
  name: AnalyticsEventName;
  identity: AnalyticsIdentity;
  /** Filtrado contra a allowlist da taxonomia antes de sair daqui. */
  properties?: Readonly<Record<string, AnalyticsPropertyValue | undefined>> | undefined;
  /**
   * Chave estável do fato de negócio (ex.: id do evento Stripe). Webhooks são
   * reentregues; sem isso a métrica infla no retry.
   */
  dedupeKey?: string | undefined;
  occurredAt?: Date | undefined;
};

/** O que o provider recebe: já validado, já minimizado, já com identidade resolvida. */
export type AnalyticsDelivery = {
  readonly name: string;
  readonly distinctId: string;
  readonly properties: Readonly<Record<string, AnalyticsPropertyValue>>;
  readonly dedupeKey: string;
  readonly occurredAt: Date;
};

export interface AnalyticsProvider {
  /** Identifica a implementação em log/diagnóstico. Nunca contém credencial. */
  readonly providerName: string;
  /** Entrega o lote. Pode lançar — o serviço trata e nunca propaga ao domínio. */
  deliver(batch: readonly AnalyticsDelivery[]): Promise<void>;
}

export type { AnalyticsEventName };
