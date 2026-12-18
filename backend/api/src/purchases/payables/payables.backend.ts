import { PostgresAccountingEventRepository } from '../../accounting-events/index.js';
import { DrizzleFinanceLedgerRepository, InMemoryFinanceLedgerRepository } from '../../finance/ledger/index.js';
import { InMemoryFinancePartyReader, PostgresFinancePartyReader } from '../../finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, InMemoryFinanceSetupRepository, provisionFinanceDefaults } from '../../finance/setup/index.js';
import { PurchaseCostUpdateService } from './cost-update.service.js';
import { InMemoryPayableNoteStore, InMemoryPurchasePayableRepository, PostgresPayableNoteStore, PostgresPurchasePayableRepository } from './payable.repository.js';
import { ReceiptPayableService } from './receipt-payable.service.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { PurchaseActorContext } from '../purchases.types.js';
import type { ConfirmedReceipt, ReceiptPayablePort } from '../receipts/receipt.types.js';
import type { CostUpdateResult } from './cost-update.service.js';
import type { EnsuredPayable, ReceiptPayableBackend } from './receipt-payable.service.js';

/**
 * F5-C4: a porta que a C2 e a C3 chamam no confirm (`ReceiptPayablePort`), na MESMA transação:
 *   `ensurePayable` → a conta a pagar (uma por recebimento, uma por nota);
 *   `afterConfirm`  → o último custo de compra e o alerta de alta (todo recebimento confirmado).
 * Junção (`app.ts`): a MESMA porta vai para `purchaseReceipts.payable` e `purchaseXmlEntry.payable`.
 */
export class PurchaseReceiptEffects<Tx = unknown> implements ReceiptPayablePort<Tx> {
  constructor(readonly payables: ReceiptPayableService<Tx>, readonly costs: PurchaseCostUpdateService<Tx>) {}

  ensurePayable(tx: Tx, ctx: PurchaseActorContext, receipt: ConfirmedReceipt): Promise<EnsuredPayable> {
    return this.payables.ensurePayable(tx, ctx, receipt);
  }

  afterConfirm(tx: Tx, ctx: PurchaseActorContext, receipt: ConfirmedReceipt): Promise<CostUpdateResult> {
    return this.costs.apply(tx, ctx, receipt);
  }
}

export function purchaseReceiptEffects<Tx>(backend: ReceiptPayableBackend<Tx>, options: { now?: () => Date; newId?: () => string } = {}): PurchaseReceiptEffects<Tx> {
  return new PurchaseReceiptEffects<Tx>(
    new ReceiptPayableService<Tx>({ backend, ...(options.now ? { now: options.now } : {}) }),
    new PurchaseCostUpdateService<Tx>({ repository: backend.repository, auditTransaction: (tx) => backend.auditTransaction(tx), ...(options.newId ? { newId: options.newId } : {}) }),
  );
}

/** Postgres: notas recebidas, cadastro, catálogo e o razão da F3 pela `tx` de quem chama (nenhuma conexão própria). */
export function postgresPayablesBackend(): ReceiptPayableBackend<DatabaseTransaction> {
  return {
    notes: new PostgresPayableNoteStore(),
    repository: new PostgresPurchasePayableRepository(),
    ledger: {
      ledger: new DrizzleFinanceLedgerRepository(), setup: new DrizzleFinanceSetupRepository(), parties: new PostgresFinancePartyReader(),
      savepoint: (tx, work) => tx.transaction(work), events: new PostgresAccountingEventRepository(),
    },
    auditTransaction: (tx) => tx,
    provision: (tx, scope) => provisionFinanceDefaults(tx, scope),
  };
}

/** A porta do confirm no Postgres (junção do `app.ts`). */
export function postgresPurchaseReceiptEffects(options: { now?: () => Date } = {}): PurchaseReceiptEffects<DatabaseTransaction> {
  return purchaseReceiptEffects(postgresPayablesBackend(), options);
}

/** Memória (app de teste): notas, último custo e o razão financeiro da F3 em memória, com o plano padrão provisionado na primeira conta. */
export function inMemoryPayablesBackend(options: { notes?: InMemoryPayableNoteStore; repository?: InMemoryPurchasePayableRepository; now?: () => Date } = {}): ReceiptPayableBackend<unknown> {
  const setup = new InMemoryFinanceSetupRepository(options.now ? { now: options.now } : {});
  return {
    notes: options.notes ?? new InMemoryPayableNoteStore(),
    repository: options.repository ?? new InMemoryPurchasePayableRepository(options.now ? { now: options.now } : {}),
    ledger: {
      ledger: new InMemoryFinanceLedgerRepository({ setup, ...(options.now ? { now: options.now } : {}) }), setup, parties: new InMemoryFinancePartyReader(),
      savepoint: (tx, work) => work(tx), ...(options.now ? { now: options.now } : {}),
    },
    auditTransaction: () => undefined,
    provision: async (_tx, scope) => setup.provisionDefaults(scope),
  };
}
