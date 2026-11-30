import type { StorageQuotaPort } from '../../storage/index.js';
import type { PlanLimitService } from './plan-limit.service.js';

/** A cota de armazenamento do plano (F0-D6c) no formato que assets e documentos usam. */
export function planStorageQuota(limits: PlanLimitService): StorageQuotaPort {
  return {
    reserve: async (input) => { await limits.reserveStorage(input); },
    confirm: async (input) => { await limits.confirmStorage(input); },
    release: async (input) => { await limits.releaseStorage(input); },
    recordReconcileNeeded: async (input) => { await limits.recordStorageReconcileNeeded(input); },
  };
}
