import { postgresReceiptBackend } from '../receipts/receipt.backend.js';
import { InMemoryPurchaseReturnRepository, PostgresPurchaseReturnRepository } from './return.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { LedgerSqlClient, StockLedgerPort } from '../../inventory/ledger/index.js';
import type { PurchaseScope } from '../purchases.types.js';
import type { InMemoryReceiptBackend, ReceiptBackend } from '../receipts/receipt.backend.js';
import type { PurchaseReturnRepository } from './return.repository.js';

/**
 * F5-C5: tudo o que a devolução usa para gravar, numa transação só (escopo da empresa, RLS): o recebimento da C2 (com as
 * compras da C1 e a PORTA do razão de estoque da B2) e a devolução. Nenhum repositório nem a porta abrem conexão (teste
 * `f5-sem-segunda-conexao.test.ts`).
 */
export interface PurchaseReturnBackend<Tx = unknown> {
  readonly receipts: ReceiptBackend<Tx>;
  readonly returns: PurchaseReturnRepository<Tx>;
  transaction<T>(scope: PurchaseScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

/** Postgres: a transação é a das compras (`withTenantScope`); o razão e o financeiro recebem a MESMA `tx`. */
export function postgresPurchaseReturnBackend(database: DatabaseService, ledger?: StockLedgerPort<LedgerSqlClient>): PurchaseReturnBackend<DatabaseTransaction> {
  const receipts = postgresReceiptBackend(database, ledger);
  return { receipts, returns: new PostgresPurchaseReturnRepository(), transaction: (scope, work) => receipts.transaction(scope, work) };
}

export type InMemoryPurchaseReturnBackend = PurchaseReturnBackend<unknown> & { readonly returns: InMemoryPurchaseReturnRepository };

/**
 * Memória: a transação do recebimento em memória (fila + razão em memória que desfaz o estoque; compras e recebimentos
 * voltam se o trabalho falha) e, por cima, as devoluções voltam ao que eram (o ROLLBACK do banco).
 */
export function inMemoryPurchaseReturnBackend(receipts: InMemoryReceiptBackend): InMemoryPurchaseReturnBackend {
  const returns = new InMemoryPurchaseReturnRepository();
  return {
    receipts,
    returns,
    transaction: <T>(scope: PurchaseScope, work: (tx: unknown) => Promise<T>): Promise<T> => receipts.transaction(scope, async (tx) => {
      const snapshot = returns.snapshot();
      try {
        return await work(tx);
      } catch (error) {
        returns.restore(snapshot);
        throw error;
      }
    }),
  };
}
