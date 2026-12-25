import { BillingRepositoryFactory, BillingService, InMemoryBillingRepository, createBillingPlansFromEnv } from '../../billing/index.js';
import { WorkspaceModuleAccessService, WorkspaceRecordsRepository } from '../../workspace-records/index.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/database.service.js';

/**
 * FIX-F6-W5: o módulo está ligado na empresa (e na licença)? A mesma pergunta que a API faz antes de abrir ou baixar um relatório,
 * para o worker, que não tem o Fastify: os mesmos registros de módulo e a mesma cobrança. Desligado, fora da licença ou do plano (4xx) → `false`; falha do
 * banco sobe (a rodada adia, não suspende).
 */
export function workerModuleEnabled(config: ConfigService, database: DatabaseService): (scope: { tenantId: string; companyId: string }, moduleId: string) => Promise<boolean> {
  const billing = new BillingService(new BillingRepositoryFactory(config, database, {
    fallbackRepository: new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) }),
  }));
  const modules = new WorkspaceModuleAccessService(new WorkspaceRecordsRepository(database), billing.features);
  return async (scope, moduleId) => {
    try {
      await modules.assertEnabled({ tenantId: scope.tenantId, companyId: scope.companyId }, moduleId, { requireExternalReadiness: false });
      return true;
    } catch (error) {
      const status = (error as { statusCode?: unknown } | null)?.statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500) return false;
      throw error;
    }
  };
}
