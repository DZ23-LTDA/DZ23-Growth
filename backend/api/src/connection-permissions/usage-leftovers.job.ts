/**
 * F7-LOTE-IA (PEND-175): rotina `acerto-limite-ia` do worker de operações, a cada 5 minutos por empresa. Acerta a reserva do limite que um processo
 * deixou aberta ao cair. A regra está em `settleLeftovers`.
 */
import { settleLeftovers } from './usage.js';

import type { OperationsJob } from '../scheduler/operations-worker.runtime.js';

const BATCH = 200;
/** Teto por rodada; o que sobrar sai na próxima. */
const MAX_BATCHES = 10;

export const usageLeftoversJob: OperationsJob = {
  name: 'acerto-limite-ia',
  everyMs: 5 * 60_000,
  async run({ database, scope, checkpoint }) {
    let processed = 0;
    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      await checkpoint();
      const count = await database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, (tx) => settleLeftovers(tx, scope, BATCH));
      processed += count;
      if (count < BATCH) break;
    }
    return { processed, failed: 0 };
  },
};
