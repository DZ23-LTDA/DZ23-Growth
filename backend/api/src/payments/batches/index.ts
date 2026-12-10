/**
 * F3-E8: pagamento em lote com aprovação por alçada (porta de eventos `payment.*` da E5 incluída).
 * Montagem do backend: Postgres (`app.database`) ou memória (app de teste, sobre o MESMO razão em
 * memória dos títulos).
 */
import { DrizzleFinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import { PostgresFinancePartyReader } from '../../finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository } from '../../finance/setup/setup.repository.js';
import { DrizzlePaymentBatchesRepository, InMemoryPaymentBatchesRepository, findBatchPaymentOwner } from './batches.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import type { FinancePartyReader } from '../../finance/ledger/ledger.service.js';
import type { FinanceScope, FinanceSetupRepository } from '../../finance/setup/setup.repository.js';
import type { PaymentBatchesBackend } from './batches.service.js';

export * from './approval-policy.js';
export * from './payment-target.js';
export * from './batches.repository.js';
export * from './batches.service.js';

export function postgresPaymentBatchesBackend(database: DatabaseService): PaymentBatchesBackend<DatabaseTransaction> {
  return {
    repository: new DrizzlePaymentBatchesRepository(),
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    parties: new PostgresFinancePartyReader(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    savepoint: (tx, work) => tx.transaction(work),
    auditTransaction: (tx) => tx,
    ownerOfPayment: (provider, providerPaymentId) => findBatchPaymentOwner(database, provider, providerPaymentId),
  };
}

export type InMemoryPaymentBatchesBackend = PaymentBatchesBackend<unknown> & { readonly repository: InMemoryPaymentBatchesRepository };

/** App de teste: lotes em memória sobre o razão e os cadastros em memória dos títulos (mesmas parcelas). */
export function inMemoryPaymentBatchesBackend(options: {
  ledger: FinanceLedgerRepository<unknown>; setup: FinanceSetupRepository<unknown>; parties: FinancePartyReader<unknown>; now?: () => Date;
}): InMemoryPaymentBatchesBackend {
  const repository = new InMemoryPaymentBatchesRepository(options.now ? { now: options.now } : {});
  return {
    repository,
    ledger: options.ledger,
    setup: options.setup,
    parties: options.parties,
    transaction: async (_scope, work) => work(undefined),
    savepoint: (tx, work) => work(tx),
    auditTransaction: () => undefined,
    ownerOfPayment: async (provider, providerPaymentId) => {
      for (const scope of repository.scopes()) {
        const item = await repository.findItemByProviderPayment(undefined, scope, providerPaymentId);
        if (item && item.provider === provider) return scope;
      }
      return null as FinanceScope | null;
    },
  };
}
