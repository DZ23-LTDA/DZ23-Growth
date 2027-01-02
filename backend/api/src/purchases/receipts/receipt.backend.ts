import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { postgresCompanyBlindCounts } from '../../inventory/counts/blind-counts.repository.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../../inventory/ledger/index.js';
import { inMemoryPurchaseBackend, postgresPurchaseBackend } from '../purchases.backend.js';
import { InMemoryReceiptCatalogReader, InMemoryReceiptRepository, PostgresReceiptCatalogReader, PostgresReceiptRepository, readAcquisitionPolicies } from './receipt.repository.js';

import type { AcquisitionCreditPolicy } from '../../../../shared/src/acquisition-credits.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { InMemoryStockLedgerRepository, LedgerSqlClient, StockLedgerPort } from '../../inventory/ledger/index.js';
import type { InMemoryPurchaseBackend, PurchaseBackend } from '../purchases.backend.js';
import type { BlindCount, PurchaseBlindCountsReader } from '../purchase-blind-count.js';
import type { PurchaseScope } from '../purchases.types.js';
import type { ReceiptCatalogReader, ReceiptRepository } from './receipt.repository.js';

/**
 * F5-C2: tudo o que o recebimento usa para gravar, numa transação só (escopo da empresa, RLS): compras da C1 (pedidos,
 * cadastros, linha do tempo), o recebimento, as regras de lote do catálogo e a PORTA do razão de estoque (B2). Nenhum
 * repositório nem a porta abrem conexão (teste `f5-sem-segunda-conexao.test.ts`).
 */
export interface ReceiptBackend<Tx = unknown> {
  readonly purchases: PurchaseBackend<Tx>;
  readonly receipts: ReceiptRepository<Tx>;
  readonly catalog: ReceiptCatalogReader<Tx>;
  readonly ledger: StockLedgerPort<Tx>;
  /**
   * FIX-O14A (R3-M-01/R3-M-02): as contagens cegas ativas de TODOS os depósitos da empresa, na mesma `tx` (só leitura). As prévias
   * de compra (devolução, recebimento, entrada por XML), o 201 do confirm e a rota de custos cortam o que deixaria achar o saldo
   * de quem não aprova inventário. Obrigatória (como a `blindCounts` do estoque, FIX-O12B); se faltar em tempo de execução, quem
   * não aprova recebe tudo oculto (falha fechada, `purchaseBlindScope`).
   */
  blindCounts: PurchaseBlindCountsReader<Tx>;
  /** FIX-F6-RISCO b: o fuso da empresa na mesma `tx` (o dia que decide se a CBS e o IBS são cobrados por fora). Sem ele, o padrão. */
  businessTimeZone?(tx: Tx, scope: PurchaseScope): Promise<string>;
  /** O regime de cada estabelecimento ativo no dia (crédito de imposto do recebimento feito à mão). Sem ele, nada é abatido. */
  acquisitionPolicies?(tx: Tx, scope: PurchaseScope, onDate: string): Promise<AcquisitionCreditPolicy[]>;
  transaction<T>(scope: PurchaseScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

/** Postgres: a transação é a das compras (`withTenantScope`); o razão recebe a MESMA `tx`. */
export function postgresReceiptBackend(database: DatabaseService, ledger?: StockLedgerPort<LedgerSqlClient>): ReceiptBackend<DatabaseTransaction> {
  const purchases = postgresPurchaseBackend(database);
  return {
    purchases,
    receipts: new PostgresReceiptRepository(),
    catalog: new PostgresReceiptCatalogReader(),
    ledger: ledger ?? new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository()),
    blindCounts: (tx, scope) => postgresCompanyBlindCounts(tx, scope),
    businessTimeZone: (tx, scope) => readCompanyTimeZone(tx, scope),
    acquisitionPolicies: (tx, scope, onDate) => readAcquisitionPolicies(tx, scope, onDate),
    transaction: (scope, work) => purchases.transaction(scope, work),
  };
}

export type InMemoryReceiptBackend = ReceiptBackend<unknown> & {
  readonly purchases: InMemoryPurchaseBackend;
  /** FIX-O14A: trocável no teste (`f.backend.blindCounts = async () => [...]`). */
  blindCounts: PurchaseBlindCountsReader<unknown>;
  readonly receipts: InMemoryReceiptRepository;
  readonly catalog: InMemoryReceiptCatalogReader;
};

/**
 * Memória: uma operação por vez (fila, como o `FOR UPDATE` serializa no Postgres), dentro da transação do razão em
 * memória (que desfaz o estoque); se o trabalho falha, pedidos, cotações, alçada e recebimentos voltam ao que eram (o
 * ROLLBACK do banco). Uma transação só (nada aninhado), como no Postgres.
 */
export function inMemoryReceiptBackend(options: { purchases?: InMemoryPurchaseBackend; ledgerRepository: InMemoryStockLedgerRepository; ledger: StockLedgerPort<unknown>;
  /** FIX-O14A: as contagens cegas ativas da empresa (padrão: nenhuma). */
  blindCounts?: (scope: PurchaseScope) => Promise<BlindCount[]> }): InMemoryReceiptBackend {
  const purchases = options.purchases ?? inMemoryPurchaseBackend();
  const receipts = new InMemoryReceiptRepository();
  let queue: Promise<unknown> = Promise.resolve();
  const unitOfWork = async <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
    const snapshot = { orders: purchases.orders.snapshot(), quotations: purchases.quotations.snapshot(), rules: purchases.rules.snapshot(), receipts: receipts.snapshot() };
    try {
      return await work(undefined);
    } catch (error) {
      purchases.orders.restore(snapshot.orders);
      purchases.quotations.restore(snapshot.quotations);
      purchases.rules.restore(snapshot.rules);
      receipts.restore(snapshot.receipts);
      throw error;
    }
  };
  return {
    purchases,
    receipts,
    catalog: new InMemoryReceiptCatalogReader(),
    ledger: options.ledger,
    blindCounts: async (_tx, scope) => (options.blindCounts ? options.blindCounts(scope) : []),
    transaction: <T>(_scope: PurchaseScope, work: (tx: unknown) => Promise<T>): Promise<T> => {
      const run = queue.then(() => options.ledgerRepository.transaction(() => unitOfWork(work)));
      queue = run.catch(() => undefined);
      return run;
    },
  };
}
