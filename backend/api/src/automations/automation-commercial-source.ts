import { businessToday } from '../../../shared/src/finance.js';
import { DrizzleCrmRepository } from '../crm/crm.repository.js';
import { postgresFinanceReadBackend } from '../finance/finance-read-backend.js';
import { MAX_TITLES_PAGE_SIZE } from '../finance/ledger/ledger.types.js';
import { DrizzleContractsRepository } from '../recurring-contracts/contracts.repository.js';

import type { CrmOpportunity, CrmOpportunityPage, CrmOpportunityQuery, CrmScope } from '../crm/crm.types.js';
import type { DatabaseService } from '../database/index.js';
import type { FinanceReadBackend } from '../finance/finance-read-backend.js';
import type { ContractQuery } from '../recurring-contracts/contracts.repository.js';
import type { RecurringContractSummary } from '../recurring-contracts/contracts.types.js';
import type { SchedulerCommercialSource } from './automation.scheduler.js';

const PAGE_SIZE = 100;
/** Mesmo teto do agendador antigo (100 páginas de 100). */
const MAX_PAGES = 100;

export type SchedulerCommercialReaders = {
  opportunities: { listOpportunities(scope: CrmScope, query: CrmOpportunityQuery): Promise<CrmOpportunityPage> };
  contracts: { list(scope: CrmScope, query?: ContractQuery): Promise<RecurringContractSummary[]> };
  /** F3-C4: razão (parcelas a receber vencidas). Sem ele, `receivable.overdue` não gera candidato. */
  finance?: FinanceReadBackend<unknown>;
  /** "Hoje" (dia de São Paulo) para o corte de vencida; padrão: agora. */
  now?: () => Date;
};

/** O agendador é do sistema: vê todos os títulos da empresa (a automação só cria tarefa interna). */
const SYSTEM_VIEW = { costCenterIds: 'all', bankAccountIds: 'all' } as const;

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
    // F3-C4: parcelas a receber vencidas do razão (não mais o JSON antigo de workspace_records), todas as páginas.
    async overdueReceivables(scope) {
      const finance = readers.finance;
      if (!finance) return [];
      const today = businessToday(readers.now?.() ?? new Date());
      return finance.transaction(scope, async (tx) => {
        const items: Array<Record<string, unknown>> = [];
        for (let page = 1; page <= MAX_PAGES; page += 1) {
          const result = await finance.ledger.listTitles(tx, scope, { direction: 'receber', status: 'vencida', today, page, pageSize: MAX_TITLES_PAGE_SIZE }, SYSTEM_VIEW);
          items.push(...result.items.map((row) => ({
            id: row.installmentId, documentId: row.documentId, direction: row.direction, status: row.status, dueDate: row.dueDate,
            openCents: row.openCents, ownerId: row.ownerId, dunningPaused: row.dunningPaused,
          })));
          if (items.length >= result.total || result.items.length < MAX_TITLES_PAGE_SIZE) break;
        }
        return items;
      });
    },
  };
}

export function postgresSchedulerCommercialSource(database: DatabaseService): SchedulerCommercialSource {
  return schedulerCommercialSource({
    opportunities: new DrizzleCrmRepository(database),
    contracts: new DrizzleContractsRepository(database),
    finance: postgresFinanceReadBackend(database) as FinanceReadBackend<unknown>,
  });
}
