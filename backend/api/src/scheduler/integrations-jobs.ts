import { FinanceJobDegradedError } from './finance-job-degraded.js';
import { ConfigService } from '../config/config.service.js';
import { purgeWebhooks } from '../integration-events/index.js';
import { marketplaceOrdersJob } from '../marketplaces/orders/order-sync.job.js';

import type { OperationsJob } from './operations-worker.runtime.js';

/**
 * F7-B5: rotinas por empresa do processo `integrations`. Uma rotina nova é UMA linha aqui (nome em kebab-case, diferente dos outros workers).
 * A entrega dos webhooks não está nesta lista: roda no laço próprio (`integrations-worker.runtime.ts`), de poucos segundos e sem esperar uma empresa pela outra.
 */
const DEFAULT_RETENTION_DAYS = 30;

/** Dias que uma entrega fica guardada depois do último andamento (7 a 365). O piso é repetido no banco. Sem a chave no `env.ts` (junção), vale o padrão. */
export function webhookRetentionDays(env: Readonly<Record<string, unknown>>): number {
  const raw = env.WEBHOOK_RETENTION_DAYS;
  if (raw === undefined) return DEFAULT_RETENTION_DAYS;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 7 || days > 365) throw new Error('WEBHOOK_RETENTION_DAYS deve ser um número inteiro de 7 a 365.');
  return days;
}

const PURGE_BATCH = 1_000;
const PURGE_BATCHES_PER_RUN = 100;

export const webhookCleanupJob: OperationsJob = {
  name: 'limpeza-webhooks',
  everyMs: 86_400_000,
  notBeforeHour: 3,
  oncePerBusinessDay: true,
  async run({ database, scope, checkpoint, logger }) {
    const days = webhookRetentionDays(ConfigService.fromEnv().env);
    let processed = 0;
    for (let batch = 0; batch < PURGE_BATCHES_PER_RUN; batch += 1) {
      await checkpoint();
      const removed = await purgeWebhooks(database, scope, days, PURGE_BATCH);
      processed += removed.deliveries;
      if (removed.deliveries < PURGE_BATCH && removed.events < PURGE_BATCH) {
        if (processed > 0) logger.info({ event: 'webhook.purged', companyId: scope.companyId, deliveries: processed, days }, 'entregas antigas de webhook apagadas');
        return { processed, failed: 0 };
      }
    }
    throw new FinanceJobDegradedError('WEBHOOK_PURGE_BACKLOG', 'Há mais entregas antigas do que a limpeza apaga por dia; ela continua na próxima rodada.');
  },
};

export const INTEGRATIONS_JOBS: readonly OperationsJob[] = [marketplaceOrdersJob, webhookCleanupJob];
