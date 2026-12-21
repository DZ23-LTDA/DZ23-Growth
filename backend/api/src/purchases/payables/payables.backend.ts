import { PostgresAccountingEventRepository } from '../../accounting-events/index.js';
import { DrizzleFinanceLedgerRepository, InMemoryFinanceLedgerRepository } from '../../finance/ledger/index.js';
import { InMemoryFinancePartyReader, PostgresFinancePartyReader } from '../../finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, InMemoryFinanceSetupRepository, provisionFinanceDefaults } from '../../finance/setup/index.js';
import { PurchaseCostUpdateService } from './cost-update.service.js';
import { PostgresOpenManualReceiptStore } from './open-manual-receipts.js';
import { InMemoryPayableNoteStore, InMemoryPurchasePayableRepository, PostgresPayableNoteStore, PostgresPurchasePayableRepository } from './payable.repository.js';
import { ReceiptPayableService } from './receipt-payable.service.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../purchases.types.js';
import type { ConfirmedReceipt, ReceiptEnteredNote, ReceiptOpenNotePayable, ReceiptPayablePort } from '../receipts/receipt.types.js';
import type { CostUpdateResult } from './cost-update.service.js';
import type { OpenManualReceiptStore } from './open-manual-receipts.js';
import type { EnsuredPayable, ReceiptPayableBackend } from './receipt-payable.service.js';

/**
 * F5-C4: a porta que a C2 e a C3 chamam no confirm (`ReceiptPayablePort`), na MESMA transação:
 *   `ensurePayable` → a conta a pagar (uma por recebimento, uma por nota);
 *   `afterConfirm`  → o último custo de compra e o alerta de alta (todo recebimento confirmado);
 *   `openNotePayables` → FIX-O11A: as notas com conta da F4 em aberto para o recebimento manual (o confirm recusa);
 *   `enteredNotes`     → FIX-O13A: as notas do fornecedor que já entraram por XML (o confirm do recebimento manual recusa);
 *   `enteredNotesBefore` → FIX-O14A: as que entraram por XML ANTES da abertura do recebimento manual (só aviso na prévia).
 * Junção (`app.ts`): a MESMA porta vai para `purchaseReceipts.payable` e `purchaseXmlEntry.payable`.
 * FIX-O12C (T-O11-09): a loja `openReceipts` é OBRIGATÓRIA — sem ela a guarda "uma conta por compra" do caminho inverso
 * ficava desligada em silêncio (`[]`). Montar a porta sem a loja é erro de configuração (falha fechada, na montagem).
 */
export const PURCHASE_RECEIPT_EFFECTS_CONFIG_ERROR = 'PURCHASE_RECEIPT_EFFECTS_CONFIG';

/** A loja do caminho inverso, conferida em tempo de execução (JS solto ou composição futura também falham fechado). */
function requireOpenReceipts<Tx>(store: unknown): OpenManualReceiptStore<Tx> {
  if (!store || typeof (store as { openNotesFor?: unknown }).openNotesFor !== 'function') {
    throw new Error(`${PURCHASE_RECEIPT_EFFECTS_CONFIG_ERROR}: a porta da conta a pagar do recebimento exige openReceipts (a loja do recebimento manual em `
      + 'aberto); sem ela o confirm criaria a segunda conta da mesma compra.');
  }
  return store as OpenManualReceiptStore<Tx>;
}

export class PurchaseReceiptEffects<Tx = unknown> implements ReceiptPayablePort<Tx> {
  readonly openReceipts: OpenManualReceiptStore<Tx>;

  constructor(readonly payables: ReceiptPayableService<Tx>, readonly costs: PurchaseCostUpdateService<Tx>, openReceipts: OpenManualReceiptStore<Tx>) {
    this.openReceipts = requireOpenReceipts<Tx>(openReceipts);
  }

  ensurePayable(tx: Tx, ctx: PurchaseActorContext, receipt: ConfirmedReceipt): Promise<EnsuredPayable> {
    return this.payables.ensurePayable(tx, ctx, receipt);
  }

  afterConfirm(tx: Tx, ctx: PurchaseActorContext, receipt: ConfirmedReceipt): Promise<CostUpdateResult> {
    return this.costs.apply(tx, ctx, receipt);
  }

  async openNotePayables(tx: Tx, scope: PurchaseScope, input: { receiptId: string; supplierPartyId: string; at: string }): Promise<ReceiptOpenNotePayable[]> {
    return this.openReceipts.openNotesFor(tx, scope, input, { lock: true });
  }

  async enteredNotes(tx: Tx, scope: PurchaseScope, input: { receiptId: string; supplierPartyId: string; purchaseOrderId: string | null; openedAt: string; at: string }):
    Promise<ReceiptEnteredNote[]> {
    return this.openReceipts.enteredNotesFor(tx, scope, input, { lock: true });
  }

  /** FIX-O14A (R3-B-01): o aviso da prévia do recebimento manual (notas que entraram por XML antes da abertura), sem trava. */
  async enteredNotesBefore(tx: Tx, scope: PurchaseScope, input: { receiptId: string; supplierPartyId: string; purchaseOrderId: string | null; openedAt: string; at: string }):
    Promise<ReceiptEnteredNote[]> {
    return this.openReceipts.enteredNotesBeforeFor ? this.openReceipts.enteredNotesBeforeFor(tx, scope, input) : [];
  }
}

export function purchaseReceiptEffects<Tx>(backend: ReceiptPayableBackend<Tx>, options: { now?: () => Date; newId?: () => string; openReceipts: OpenManualReceiptStore<Tx> }): PurchaseReceiptEffects<Tx> {
  // FIX-O12C (T-O11-09): sem `openReceipts` (nem as opções) → erro de configuração ANTES de montar qualquer serviço.
  const openReceipts = requireOpenReceipts<Tx>((options as Partial<typeof options> | undefined)?.openReceipts);
  return new PurchaseReceiptEffects<Tx>(
    new ReceiptPayableService<Tx>({ backend, ...(options.now ? { now: options.now } : {}) }),
    new PurchaseCostUpdateService<Tx>({ repository: backend.repository, auditTransaction: (tx) => backend.auditTransaction(tx), ...(options.newId ? { newId: options.newId } : {}) }),
    openReceipts,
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
  // FIX-O11A: no Postgres o confirm do recebimento manual confere o caminho inverso (conta da F4 antes do recebimento).
  return purchaseReceiptEffects(postgresPayablesBackend(), { ...options, openReceipts: new PostgresOpenManualReceiptStore() });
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
