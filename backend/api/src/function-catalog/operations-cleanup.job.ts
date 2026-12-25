/**
 * F7-FIX-K4 (achado 8): rotina `limpeza-pedidos-ia` do worker de operações, uma vez por dia por empresa. Apaga o CONTEÚDO do pedido que uma IA
 * preparou: 90 dias depois de terminar, ou 365 se nunca se soube o resultado. O estado, os hashes e a trilha ficam.
 *
 * Os prazos estão na função do banco (`dz23_private.connection_operations_purge`), a única que o gatilho deixa esvaziar um pedido.
 */
import { sql } from 'drizzle-orm';

import { integerOf } from '../connection-permissions/connection-permissions.repository.js';

import type { ConnectionScope } from '../connection-permissions/types.js';
import type { DatabaseService } from '../database/index.js';
import type { OperationsJob } from '../scheduler/operations-worker.runtime.js';

const BATCH = 500;
/** Teto por rodada; o que sobrar sai no dia seguinte. */
const MAX_BATCHES = 50;

export async function purgeAgentRequests(database: Pick<DatabaseService, 'withTenantScope'>, { tenantId, companyId }: ConnectionScope, limit: number): Promise<number> {
  return database.withTenantScope({ tenantId, companyId }, async (tx) => {
    const { rows } = await tx.execute(sql`SELECT dz23_private.connection_operations_purge(${tenantId}, ${companyId}, ${limit}::integer) AS purged`);
    return integerOf((rows[0] as { purged?: unknown } | undefined)?.purged);
  });
}

export function createAgentRequestsCleanupJob(purge: typeof purgeAgentRequests = purgeAgentRequests): OperationsJob {
  return {
    name: 'limpeza-pedidos-ia',
    everyMs: 24 * 60 * 60_000,
    oncePerBusinessDay: true,
    notBeforeHour: 3,
    async run({ database, scope, checkpoint }) {
      let processed = 0;
      for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
        await checkpoint();
        const count = await purge(database, scope, BATCH);
        processed += count;
        if (count < BATCH) break;
      }
      return { processed, failed: 0 };
    },
  };
}

export const agentRequestsCleanupJob: OperationsJob = createAgentRequestsCleanupJob();
