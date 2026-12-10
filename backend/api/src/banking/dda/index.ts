/**
 * F3-D6: DDA (boletos emitidos contra a empresa → contas a pagar sugeridas). Montagem do backend: Postgres
 * (`app.database`) ou memória (app de teste, sobre o MESMO razão em memória dos títulos).
 */
import { DrizzleFinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import { InMemoryFinancePartyReader, PostgresFinancePartyReader } from '../../finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository } from '../../finance/setup/setup.repository.js';
import { DrizzleDdaRepository, InMemoryDdaRepository, InMemoryDdaSupplierDirectory, PostgresDdaSupplierDirectory } from './dda.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import type { FinancePartyReader } from '../../finance/ledger/ledger.service.js';
import type { FinanceSetupRepository } from '../../finance/setup/setup.repository.js';
import type { DdaBackend } from './dda.service.js';

export * from './dda.repository.js';
export * from './dda.service.js';

export function postgresDdaBackend(database: DatabaseService): DdaBackend<DatabaseTransaction> {
  return {
    repository: new DrizzleDdaRepository(),
    suppliers: new PostgresDdaSupplierDirectory(database),
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    parties: new PostgresFinancePartyReader(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    savepoint: (tx, work) => tx.transaction(work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryDdaBackend = DdaBackend<unknown> & { readonly repository: InMemoryDdaRepository; readonly suppliers: InMemoryDdaSupplierDirectory };

/** App de teste: DDA em memória sobre o razão, os cadastros e as pessoas em memória dos títulos. */
export function inMemoryDdaBackend(options: {
  ledger: FinanceLedgerRepository<unknown>; setup: FinanceSetupRepository<unknown>; parties: FinancePartyReader<unknown>; now?: () => Date;
}): InMemoryDdaBackend {
  return {
    repository: new InMemoryDdaRepository(options.now ? { now: options.now } : {}),
    // Fornecedor criado pelo DDA entra no leitor de pessoas do razão em memória (o título aceita a pessoa).
    suppliers: new InMemoryDdaSupplierDirectory(options.parties instanceof InMemoryFinancePartyReader ? options.parties : undefined),
    ledger: options.ledger,
    setup: options.setup,
    parties: options.parties,
    transaction: async (_scope, work) => work(undefined),
    savepoint: (tx, work) => work(tx),
    auditTransaction: () => undefined,
  };
}
