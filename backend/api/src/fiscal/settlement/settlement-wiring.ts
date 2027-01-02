import { postgresEstablishmentTimeZones } from '../../accounting-events/index.js';
import { AuditWriteError } from '../../audit-trail/audit-writer.js';
import { DrizzleFinanceLedgerRepository } from '../../finance/ledger/index.js';
import { saleTaxesKey } from '../../finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../../finance/ledger/ledger.service.js';
import { FinanceReturnCancellationService } from '../../finance/returns/return-cancellation.service.js';
import { FinanceReturnService } from '../../finance/returns/return.service.js';
import { PostgresReturnRequestRepository, returnMoneyReference } from '../events/returns/index.js';
import { DrizzleFinanceSetupRepository } from '../../finance/setup/index.js';
import { FISCAL_FINANCE_ACTOR, FinanceWithholdingService } from '../../finance/withholding/index.js';
import { SaleReturnUndoService } from '../../inventory/sale-return-undo.service.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { PostgresSettlementFiscalReader, PostgresSettlementLinkRepository, fiscalTitleResolver, postgresSettlementConsumerBackend } from './settlement-link.repository.js';
import { SettlementLinkConsumer, SettlementLinkService } from './settlement-link.service.js';

import type { HeldReturnEffectsPort } from '../events/returns/index.js';
import type { FiscalCalculationReader } from '../../accounting-events/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerAuditWriter } from '../../finance/ledger/ledger.service.js';
import type { CancellationDateRule, ReversalDateRule } from '../../finance/period-lock/index.js';
import type { FiscalTitleResolver } from '../../finance/returns/return.service.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';

/**
 * F4-H4: junção do contrato F3↔F4 no Postgres — as MESMAS peças na emissão (retenção na autorização, estorno no cancelamento — da nota e da devolução),
 * na devolução (`FinanceReturnService` pela `returnFinanceEffects` da E4) e na rotina `conferencia-liquidacao` do worker fiscal.
 * A trilha da F3 grava como sistema (`sistema:contrato-fiscal`) na transação do fato.
 */
export function postgresFiscalFinanceContract(options: {
  audit: FinanceLedgerAuditWriter<DatabaseTransaction>; calculations: FiscalCalculationReader<DatabaseTransaction>;
  /** Só os testes trocam: relógio, regra da data do estorno e os títulos da nota original. */
  now?: () => Date; reversalDateRule?: ReversalDateRule; cancellationDateRule?: CancellationDateRule; titles?: FiscalTitleResolver<DatabaseTransaction>;
}) {
  const ledger = new FinanceLedgerService({ ...postgresFinanceLedgerDeps({ audit: options.audit, ...(options.now ? { now: options.now } : {}) }),
    ...(options.reversalDateRule ? { reversalDateRule: options.reversalDateRule } : {}), ...(options.cancellationDateRule ? { cancellationDateRule: options.cancellationDateRule } : {}) });
  const repository = new DrizzleFinanceLedgerRepository();
  const withholding = new FinanceWithholdingService({ ledger, repository });
  const fiscal = new PostgresSettlementFiscalReader();
  const titles = options.titles ?? withTaxSupplement(fiscalTitleResolver(fiscal, withholding), fiscal, repository);
  const setup = new DrizzleFinanceSetupRepository();
  const returns = new FinanceReturnService({ ledger, repository, setup, titles });
  const cancellations = new FinanceReturnCancellationService({ ledger, repository, setup, titles });
  const stock = new SaleReturnUndoService({ audit: (event, tx) => options.audit(event, tx, FISCAL_FINANCE_ACTOR), ...(options.now ? { now: options.now } : {}) });
  const requests = new PostgresReturnRequestRepository();
  const held: HeldReturnEffectsPort<DatabaseTransaction> = {
    recordReturn: (tx, scope, input) => returns.recordReturn(tx, scope, input),
    handDiscountCents: (tx, scope, originalDocumentId) => returns.handDiscountCents(tx, scope, originalDocumentId),
    // A ordem das travas é venda, estoque, títulos.
    async undoHeld(tx, scope, { requestId, reference, originalDocumentId, cancelledBy }) {
      await stock.undoReturn(tx, scope, { returnId: requestId, cancelledBy });
      if (reference !== null) await cancellations.undoReturn(tx, scope, { fiscalDocumentId: reference, originalDocumentId, cancelledBy, reason: 'Devolução guardada desfeita antes de a nota sair.' });
    },
  };
  const settlement = new SettlementLinkService({ fiscal, links: new PostgresSettlementLinkRepository(), finance: withholding, calculations: options.calculations,
    returns: cancellations, stock,
    returnReference: async (tx, scope, note) => (await returnMoneyReference(requests, tx, scope, note.requestId, note.id)).reference, timeZones: postgresEstablishmentTimeZones });
  return { settlement, returns, held, cancellations, withholding };
}

/** R27-B6 (PEND-146): o imposto cobrado num título à parte também é da venda; a devolução o devolve junto. A conferência da nota não muda. */
function withTaxSupplement(base: FiscalTitleResolver<DatabaseTransaction>, fiscal: PostgresSettlementFiscalReader, repository: DrizzleFinanceLedgerRepository): FiscalTitleResolver<DatabaseTransaction> {
  return {
    async titlesOf(tx, scope, fiscalDocumentId) {
      const ids = await base.titlesOf(tx, scope, fiscalDocumentId);
      const saleId = (await fiscal.document(tx, scope, fiscalDocumentId))?.salesDocumentId;
      const supplement = saleId ? await repository.findByIdempotencyKey(tx, scope, 'document', saleTaxesKey(saleId)) : null;
      return supplement && !ids.includes(supplement) ? [...ids, supplement] : ids;
    },
  };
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

/**
 * FIX-O17: título com erro inesperado na rodada → a rotina termina com falha (o código vai para o log do worker e a saúde das
 * rotinas conta a falha; seguidas, a rotina aparece "degradada" no cartão de saúde) — tanto enquanto o cursor espera o título
 * (`FISCAL_SETTLEMENT_LINK_RETRYING`) quanto enquanto existir título deixado para trás ainda não conferido de novo
 * (`FISCAL_SETTLEMENT_LINK_SKIPPED`; FIX-O18: o aviso durável fica na trilha de auditoria, e a rotina reconfere esses títulos a cada
 * rodada). O que a rodada conseguiu conferir já ficou gravado. FIX-O19 (T1): é falha "de saúde" (`FinanceJobDegradedError`): o
 * worker mantém a marca de frequência e a próxima rodada vem em `SETTLEMENT_LINK_EVERY_MS`, não a cada tick.
 */
export class SettlementLinkJobError extends FinanceJobDegradedError {
  declare readonly code: 'FISCAL_SETTLEMENT_LINK_RETRYING' | 'FISCAL_SETTLEMENT_LINK_SKIPPED';

  constructor(code: 'FISCAL_SETTLEMENT_LINK_RETRYING' | 'FISCAL_SETTLEMENT_LINK_SKIPPED', report: { failed: number; openSkipped: number }) {
    super(code, code === 'FISCAL_SETTLEMENT_LINK_SKIPPED'
      ? `A conferência da liquidação tem ${report.openSkipped} título(s) deixado(s) para trás depois de várias rodadas com erro; o vínculo deles não foi recalculado. Avise o suporte.`
      : `A conferência da liquidação falhou em ${report.failed} título(s) e tenta de novo na próxima rodada.`);
    this.name = 'SettlementLinkJobError';
  }
}

export function createSettlementLinkJob(build: (database: DatabaseService, logger: FinanceJobContext['logger']) => SettlementLinkConsumer<DatabaseTransaction> = (database, logger) =>
  new SettlementLinkConsumer({
    backend: postgresSettlementConsumerBackend(database),
    service: postgresFiscalFinanceContract({ audit: refuseLedgerWrites, calculations: { get: async () => null } }).settlement,
    logger: { error: (payload, message) => logger.error(payload, message) },
  })): FinanceJob {
  return {
    name: SETTLEMENT_LINK_JOB,
    everyMs: SETTLEMENT_LINK_EVERY_MS,
    async run(ctx) {
      const report = await build(ctx.database, ctx.logger).run({ tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId });
      if (report.openSkipped > 0) throw new SettlementLinkJobError('FISCAL_SETTLEMENT_LINK_SKIPPED', report);
      if (report.failed > 0) throw new SettlementLinkJobError('FISCAL_SETTLEMENT_LINK_RETRYING', report);
      return { processed: report.recomputed, failed: 0 };
    },
  };
}

export const settlementLinkFiscalJob: FinanceJob = createSettlementLinkJob();
