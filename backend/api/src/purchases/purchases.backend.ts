import { InMemoryApprovalRuleRepository, PostgresApprovalRuleRepository } from './approvals/approval-rules.repository.js';
import { InMemoryPurchaseOrderRepository } from './orders/in-memory-order.repository.js';
import { PostgresPurchaseOrderRepository } from './orders/order.repository.js';
import { InMemoryPurchaseReferenceReader, PostgresPurchaseReferenceReader } from './purchase-references.js';
import { InMemoryPurchaseQuotationRepository, PostgresPurchaseQuotationRepository } from './quotations/quotation.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { ApprovalRuleRepository } from './approvals/approval-rules.repository.js';
import type { PurchaseOrderRepository } from './orders/order.repository.js';
import type { PurchaseReferenceReader } from './purchase-references.js';
import type { PurchaseScope } from './purchases.types.js';
import type { PurchaseQuotationRepository } from './quotations/quotation.repository.js';

/**
 * F5-C1: tudo o que os serviços de compras usam para gravar. Uma operação = UMA transação (`transaction`, no escopo da
 * empresa, RLS); os repositórios recebem a `tx` e nunca abrem conexão (regra "nenhuma segunda conexão com transação
 * aberta", teste `f5-sem-segunda-conexao.test.ts`).
 */
export interface PurchaseBackend<Tx = unknown> {
  readonly orders: PurchaseOrderRepository<Tx>;
  readonly quotations: PurchaseQuotationRepository<Tx>;
  readonly rules: ApprovalRuleRepository<Tx>;
  readonly references: PurchaseReferenceReader<Tx>;
  transaction<T>(scope: PurchaseScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Ponto de salvamento dentro da transação (a corrida da chave única desfaz só a tentativa). */
  savepoint<T>(tx: Tx, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export function postgresPurchaseBackend(database: DatabaseService): PurchaseBackend<DatabaseTransaction> {
  return {
    orders: new PostgresPurchaseOrderRepository(),
    quotations: new PostgresPurchaseQuotationRepository(),
    rules: new PostgresApprovalRuleRepository(),
    references: new PostgresPurchaseReferenceReader(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    savepoint: (tx, work) => tx.transaction(work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryPurchaseBackend = PurchaseBackend<unknown> & {
  readonly orders: InMemoryPurchaseOrderRepository;
  readonly quotations: InMemoryPurchaseQuotationRepository;
  readonly rules: InMemoryApprovalRuleRepository;
  readonly references: InMemoryPurchaseReferenceReader;
};

/**
 * Memória: transações uma por vez (fila, como o `FOR UPDATE` serializa no Postgres) e, se o trabalho falha, pedidos,
 * cotações e alçada voltam ao que eram.
 */
export function inMemoryPurchaseBackend(options: { now?: () => Date } = {}): InMemoryPurchaseBackend {
  const orders = new InMemoryPurchaseOrderRepository();
  const quotations = new InMemoryPurchaseQuotationRepository();
  const rules = new InMemoryApprovalRuleRepository(options.now);
  const references = new InMemoryPurchaseReferenceReader();
  let queue: Promise<unknown> = Promise.resolve();
  return {
    orders,
    quotations,
    rules,
    references,
    transaction: <T>(_scope: PurchaseScope, work: (tx: unknown) => Promise<T>): Promise<T> => {
      const run = queue.then(async () => {
        const snapshot = { orders: orders.snapshot(), quotations: quotations.snapshot(), rules: rules.snapshot() };
        try {
          return await work(undefined);
        } catch (error) {
          orders.restore(snapshot.orders);
          quotations.restore(snapshot.quotations);
          rules.restore(snapshot.rules);
          throw error;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
    savepoint: (tx, work) => work(tx),
    auditTransaction: () => undefined,
  };
}
