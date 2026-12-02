import { DrizzleCrmRepository } from '../crm/crm.repository.js';
import { DrizzleContractsRepository } from '../recurring-contracts/contracts.repository.js';

import type { CrmOpportunity, CrmOpportunityPage, CrmOpportunityQuery, CrmScope } from '../crm/crm.types.js';
import type { DatabaseService } from '../database/index.js';
import type { ContractQuery } from '../recurring-contracts/contracts.repository.js';
import type { RecurringContractSummary } from '../recurring-contracts/contracts.types.js';
import type { SchedulerCommercialSource } from './automation.scheduler.js';

const PAGE_SIZE = 100;
/** Mesmo teto do agendador antigo (100 páginas de 100). */
const MAX_PAGES = 100;

export type SchedulerCommercialReaders = {
  opportunities: { listOpportunities(scope: CrmScope, query: CrmOpportunityQuery): Promise<CrmOpportunityPage> };
  contracts: { list(scope: CrmScope, query?: ContractQuery): Promise<RecurringContractSummary[]> };
};

/**
 * F2-I2: fonte comercial do agendador de automações sobre os repositórios do domínio novo (funil C7
 * e contratos recorrentes D3), na RLS da empresa. Postgres por padrão; em teste, repositórios em memória.
 */
export function schedulerCommercialSource(readers: SchedulerCommercialReaders): SchedulerCommercialSource {
  return {
    async openOpportunities(scope) {
      const items: CrmOpportunity[] = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const result = await readers.opportunities.listOpportunities(scope, { status: 'aberta', page, pageSize: PAGE_SIZE });
        items.push(...result.items);
        if (items.length >= result.total || result.items.length < PAGE_SIZE) break;
      }
      return items.map((item) => ({ ...item }));
    },
    async activeContracts(scope) {
      return (await readers.contracts.list(scope, { status: 'ativo' })).map((contract) => ({ ...contract }));
    },
  };
}

export function postgresSchedulerCommercialSource(database: DatabaseService): SchedulerCommercialSource {
  return schedulerCommercialSource({
    opportunities: new DrizzleCrmRepository(database),
    contracts: new DrizzleContractsRepository(database),
  });
}
