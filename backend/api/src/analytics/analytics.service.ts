import { randomUUID } from 'node:crypto';

import {
  analyticsEventDefinition,
  type AnalyticsEventDefinition,
} from './analytics.taxonomy.js';
import { withoutAuditOrigin } from '../audit-trail/audit-origin.js';
import type {
  AnalyticsDelivery,
  AnalyticsEvent,
  AnalyticsIdentity,
  AnalyticsProvider,
  AnalyticsPropertyValue,
} from './analytics.types.js';

export type AnalyticsLogger = {
  warn(payload: Record<string, unknown>, message: string): void;
  error(payload: Record<string, unknown>, message: string): void;
};

export type AnalyticsServiceOptions = {
  provider: AnalyticsProvider;
  logger?: AnalyticsLogger | undefined;
  /** Teto do buffer. Provider fora do ar não pode virar vazamento de memória. */
  maxBufferedEvents?: number | undefined;
  maxBatchSize?: number | undefined;
  now?: (() => Date) | undefined;
};

const DEFAULT_MAX_BUFFERED_EVENTS = 500;
const DEFAULT_MAX_BATCH_SIZE = 20;

/**
 * Ponto único por onde o produto fala com analytics.
 *
 * Três garantias que o domínio pode assumir:
 *
 *  1. `capture` NUNCA lança e NUNCA aguarda rede. Analytics é efeito
 *     secundário: se o PostHog cair, a venda, o cadastro e o pagamento seguem.
 *  2. Só sai o que a taxonomia declara. Nome desconhecido é descartado; chave de
 *     propriedade fora da allowlist é removida antes de chegar ao provider.
 *  3. Evento CLIENT_REQUIRED é recusado. O servidor não finge medir o que não vê.
 */
export class AnalyticsService {
  private readonly provider: AnalyticsProvider;
  private logger: AnalyticsLogger | undefined;
  private readonly maxBufferedEvents: number;
  private readonly maxBatchSize: number;
  private readonly now: () => Date;

  private buffer: AnalyticsDelivery[] = [];
  private draining: Promise<void> | undefined;
  private scheduled: NodeJS.Immediate | undefined;
  private droppedForOverflow = 0;

  constructor(options: AnalyticsServiceOptions) {
    this.provider = options.provider;
    this.logger = options.logger;
    this.maxBufferedEvents = options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
    this.maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    this.now = options.now ?? (() => new Date());
  }

  get providerName(): string {
    return this.provider.providerName;
  }

  /**
   * O serviço é construído antes do logger do Fastify existir. Ligar depois
   * evita duplicar a árvore de dependências só por causa de um log.
   */
  attachLogger(logger: AnalyticsLogger): void {
    this.logger = logger;
  }

  /** Dispara e esquece. Chamável de dentro de transação sem risco de latência. */
  capture(event: AnalyticsEvent): void {
    try {
      const delivery = this.prepare(event);
      if (!delivery) {
        return;
      }
      if (this.buffer.length >= this.maxBufferedEvents) {
        this.droppedForOverflow += 1;
        return;
      }
      this.buffer.push(delivery);
      this.scheduleDrain();
    } catch (error) {
      // Um bug aqui não pode derrubar o fluxo que estava sendo medido.
      this.logger?.error(
        { err: error instanceof Error ? error.message : 'unknown', event: event.name },
        'analytics capture failed',
      );
    }
  }

  /**
   * Esvazia o buffer. Usado no shutdown e nos testes. Nunca lança e nunca fica
   * preso: o prazo existe porque `flush` roda no `onClose`, e um provider que
   * aceita a conexão e nunca responde travaria o encerramento da API.
   */
  async flush(timeoutMs = 5_000): Promise<void> {
    const prazo = this.now().getTime() + timeoutMs;

    while (this.buffer.length > 0 || this.draining) {
      const restante = prazo - this.now().getTime();
      if (restante <= 0) {
        // A entrega estourou o prazo do encerramento. O lote se perde; o fato
        // de negócio continua registrado no banco e pode ser reprocessado.
        this.logger?.warn({ provider: this.provider.providerName }, 'analytics flush timed out');
        return;
      }

      // `drain` não é aguardado direto: um provider que aceita a conexão e
      // nunca responde prenderia o await, e o prazo nunca seria consultado.
      if (!this.draining) {
        void this.drain();
      }
      const pendente = this.draining;
      if (!pendente) {
        return;
      }
      await Promise.race([pendente, delay(restante)]);
    }

    if (this.droppedForOverflow > 0) {
      this.logger?.warn(
        { dropped: this.droppedForOverflow, provider: this.provider.providerName },
        'analytics buffer overflow — events discarded',
      );
      this.droppedForOverflow = 0;
    }
  }

  private prepare(event: AnalyticsEvent): AnalyticsDelivery | undefined {
    const definition = analyticsEventDefinition(event.name);
    if (!definition) {
      this.logger?.warn({ event: event.name }, 'analytics event is not declared in the taxonomy');
      return undefined;
    }
    if (definition.observability === 'CLIENT_REQUIRED') {
      this.logger?.warn(
        { event: event.name },
        'analytics event is CLIENT_REQUIRED and cannot be proven server-side',
      );
      return undefined;
    }

    const distinctId = resolveDistinctId(event.identity);
    if (!distinctId) {
      this.logger?.warn({ event: event.name }, 'analytics event has no usable identity');
      return undefined;
    }

    return {
      name: definition.name,
      distinctId,
      properties: this.minimize(definition, event),
      dedupeKey: event.dedupeKey ?? randomUUID(),
      occurredAt: event.occurredAt ?? this.now(),
    };
  }

  /**
   * Minimização (LGPD): parte da allowlist da taxonomia, não do que o call site
   * mandou. Campo novo só passa a sair depois de declarado e revisado.
   */
  private minimize(
    definition: AnalyticsEventDefinition,
    event: AnalyticsEvent,
  ): Record<string, AnalyticsPropertyValue> {
    const allowed = new Set(definition.properties);
    const minimized: Record<string, AnalyticsPropertyValue> = {};

    const identityProperties: Record<string, string | undefined> = {
      tenant_id: event.identity.tenantId,
      company_id: event.identity.companyId,
    };
    for (const [key, value] of Object.entries({ ...identityProperties, ...(event.properties ?? {}) })) {
      if (!allowed.has(key) || value === undefined) {
        continue;
      }
      minimized[key] = value as AnalyticsPropertyValue;
    }

    minimized['funnel_stage'] = definition.stage;
    return minimized;
  }

  private scheduleDrain(): void {
    if (this.scheduled || this.draining) {
      return;
    }
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      void this.drain();
    });
    // Analytics pendente não pode segurar o processo aberto no shutdown.
    this.scheduled.unref?.();
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return this.draining;
    }
    if (this.buffer.length === 0) {
      return;
    }
    const batch = this.buffer.splice(0, this.maxBatchSize);
    // Medição de uso, com eventos de muita gente juntos: não é obra da ação que só acordou a fila.
    this.draining = withoutAuditOrigin(() => this.provider.deliver(batch))
      .catch((error: unknown) => {
        // Descarta o lote: repetir indefinidamente transformaria analytics em
        // pressão sobre um provedor já degradado, e o dado não vale isso.
        this.logger?.warn(
          {
            provider: this.provider.providerName,
            discarded: batch.length,
            err: error instanceof Error ? error.message : 'unknown',
          },
          'analytics delivery failed',
        );
      })
      .finally(() => {
        this.draining = undefined;
        if (this.buffer.length > 0) {
          this.scheduleDrain();
        }
      });
    return this.draining;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * `distinct_id` pseudônimo e estável: UUID interno do usuário quando existe,
 * senão o tenant. Nunca e-mail, telefone ou documento — o PostHog não precisa
 * saber quem é a pessoa para medir o funil, e o prefixo mantém os dois espaços
 * de identificador separados.
 */
export function resolveDistinctId(identity: AnalyticsIdentity): string | undefined {
  if (identity.userId) {
    return `user_${identity.userId}`;
  }
  if (identity.tenantId) {
    return `tenant_${identity.tenantId}`;
  }
  if (identity.anonymousId) {
    return `anon_${identity.anonymousId}`;
  }
  return undefined;
}
