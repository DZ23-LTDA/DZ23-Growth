import { AuditWriteError } from '../../audit-trail/audit-writer.js';
import { DrizzleFinanceLedgerRepository } from '../../finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../../finance/ledger/ledger.service.js';
import { FinanceReturnService } from '../../finance/returns/return.service.js';
import { DrizzleFinanceSetupRepository } from '../../finance/setup/index.js';
import { FinanceWithholdingService } from '../../finance/withholding/index.js';
import { PostgresSettlementFiscalReader, PostgresSettlementLinkRepository, fiscalTitleResolver, postgresSettlementConsumerBackend } from './settlement-link.repository.js';
import { SettlementLinkConsumer, SettlementLinkService } from './settlement-link.service.js';

import type { FiscalCalculationReader } from '../../accounting-events/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerAuditWriter } from '../../finance/ledger/ledger.service.js';
import type { FinanceJob } from '../../scheduler/finance-worker.runtime.js';

/**
 * F4-H4: junção do contrato F3↔F4 no Postgres — as MESMAS peças na emissão (retenção na autorização, estorno no cancelamento),
 * na devolução (`FinanceReturnService` pela `returnFinanceEffects` da E4) e na rotina `conferencia-liquidacao` do worker fiscal.
 * A trilha da F3 grava como sistema (`sistema:contrato-fiscal`) na transação do fato.
 */
export function postgresFiscalFinanceContract(options: { audit: FinanceLedgerAuditWriter<DatabaseTransaction>; calculations: FiscalCalculationReader<DatabaseTransaction> }) {
  const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: options.audit }));
  const repository = new DrizzleFinanceLedgerRepository();
  const withholding = new FinanceWithholdingService({ ledger, repository });
  const fiscal = new PostgresSettlementFiscalReader();
  const settlement = new SettlementLinkService({ fiscal, links: new PostgresSettlementLinkRepository(), finance: withholding, calculations: options.calculations });
  const returns = new FinanceReturnService({ ledger, repository, setup: new DrizzleFinanceSetupRepository(), titles: fiscalTitleResolver(fiscal, withholding) });
  return { settlement, returns, withholding };
}

/* ------------------------------------------------------------------------------------------------
 * Rotina `conferencia-liquidacao` do worker fiscal
 * ---------------------------------------------------------------------------------------------- */

export const SETTLEMENT_LINK_JOB = 'conferencia-liquidacao';
export const SETTLEMENT_LINK_EVERY_MS = 10 * 60_000;

/** A rotina só RECALCULA o vínculo (lê o título pela porta da F3); nunca grava no financeiro — a trilha da F3 fica recusada. */
const refuseLedgerWrites: FinanceLedgerAuditWriter<DatabaseTransaction> = async () => {
  throw new AuditWriteError(new Error('a conferência da liquidação não grava no financeiro'));
};

export function createSettlementLinkJob(build: (database: DatabaseService) => SettlementLinkConsumer<DatabaseTransaction> = (database) => new SettlementLinkConsumer({
  backend: postgresSettlementConsumerBackend(database),
  service: postgresFiscalFinanceContract({ audit: refuseLedgerWrites, calculations: { get: async () => null } }).settlement,
})): FinanceJob {
  return {
    name: SETTLEMENT_LINK_JOB,
    everyMs: SETTLEMENT_LINK_EVERY_MS,
    async run(ctx) {
      const report = await build(ctx.database).run({ tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId });
      return { processed: report.recomputed, failed: 0 };
    },
  };
}

export const settlementLinkFiscalJob: FinanceJob = createSettlementLinkJob();
