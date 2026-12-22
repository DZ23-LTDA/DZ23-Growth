import { InMemoryOpenManualReceiptStore, PostgresOpenManualReceiptStore } from '../payables/open-manual-receipts.js';
import { PurchaseReceiptService } from '../receipts/receipt.service.js';
import { postgresReceiptBackend } from '../receipts/receipt.backend.js';
import { PostgresReceivedDocumentReader, storageXmlStore } from './received-document.reader.js';
import { PostgresXmlEntryRepository } from './xml-entry.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { LedgerSqlClient, StockLedgerPort } from '../../inventory/ledger/index.js';
import type { PurchaseScope } from '../purchases.types.js';
import type { InMemoryReceiptBackend } from '../receipts/receipt.backend.js';
import type { ReceiptPayablePort } from '../receipts/receipt.types.js';
import type { InMemoryReceivedDocuments } from './received-document.reader.js';
import type { XmlEntryBackend } from './xml-entry.service.js';
import type { InMemoryXmlEntryRepository } from './xml-entry.repository.js';

/**
 * F5-C3: montagem da entrada por XML. Postgres: UMA transação por operação (`withTenantScope` das compras); o recebimento,
 * o razão, a leitura da nota e a entrada recebem a MESMA `tx` (nenhuma segunda conexão). Memória: a transação do
 * recebimento (fila, razão em memória que desfaz o estoque) mais o desfazer das entradas e vínculos se o trabalho falha.
 */
export function postgresXmlEntryBackend(database: DatabaseService, options: {
  storage?: { getObject(key: string): Promise<{ body: Uint8Array }> } | undefined;
  ledger?: StockLedgerPort<LedgerSqlClient>;
  payable?: ReceiptPayablePort<DatabaseTransaction>;
  now?: () => Date;
} = {}): XmlEntryBackend<DatabaseTransaction> {
  const receiptBackend = postgresReceiptBackend(database, options.ledger);
  return {
    receipts: new PurchaseReceiptService<DatabaseTransaction>({ backend: receiptBackend, ...(options.now ? { now: options.now } : {}), ...(options.payable ? { payable: options.payable } : {}) }),
    documents: new PostgresReceivedDocumentReader(),
    xml: storageXmlStore(options.storage),
    entries: new PostgresXmlEntryRepository(),
    openReceipts: new PostgresOpenManualReceiptStore(),
    transaction: (scope: PurchaseScope, work) => receiptBackend.transaction(scope, work),
    ...(options.now ? { now: options.now } : {}),
  };
}

export function inMemoryXmlEntryBackend(options: {
  receiptBackend: InMemoryReceiptBackend;
  documents: InMemoryReceivedDocuments;
  entries: InMemoryXmlEntryRepository;
  payable?: ReceiptPayablePort<unknown>;
  now?: () => Date;
}): XmlEntryBackend<unknown> {
  return {
    receipts: new PurchaseReceiptService<unknown>({ backend: options.receiptBackend, ...(options.now ? { now: options.now } : {}), ...(options.payable ? { payable: options.payable } : {}) }),
    documents: options.documents,
    xml: options.documents,
    entries: options.entries,
    // FIX-O10B: o recebimento manual em aberto sobre os recebimentos, o cadastro e as notas desta mesma memória.
    openReceipts: new InMemoryOpenManualReceiptStore({
      receipts: (scope) => options.receiptBackend.receipts.allOf(scope),
      partyDocument: (scope, partyId) => options.entries.partyDocument(undefined, scope, partyId),
      note: async (scope, noteId) => {
        const note = await options.documents.read(undefined, scope, noteId);
        if (!note) return null;
        return { emitterCnpj: note.emitterCnpj, issuedAt: note.issuedAt ?? null, entered: (await options.entries.findByAccessKey(undefined, scope, note.accessKey)) !== null };
      },
      // FIX-O11A: as notas da memória para o caminho inverso (conta da F4 antes do recebimento manual).
      notes: async (scope) => Promise.all(options.documents.allOf(scope).map(async (note) => ({
        id: note.id, accessKey: note.accessKey, emitterCnpj: note.emitterCnpj, issuedAt: note.issuedAt ?? null, totalCents: null, payableDocumentId: note.payableDocumentId,
        entered: (await options.entries.findByAccessKey(undefined, scope, note.accessKey)) !== null,
      }))),
      // FIX-O13A: as notas que entraram pela entrada por XML (o confirm do recebimento manual em conferência recusa).
      enteredNotes: async (scope) => {
        const notes = new Map(options.documents.allOf(scope).map((note) => [note.id, note]));
        const opened = new Map(options.receiptBackend.receipts.allOf(scope).map((receipt) => [receipt.id, receipt.createdAt]));
        return options.entries.entriesOf(scope).flatMap((entry) => {
          const note = entry.kind === 'entrada_xml' && entry.receivedFiscalDocumentId ? notes.get(entry.receivedFiscalDocumentId) : undefined;
          const enteredAt = entry.receiptId ? opened.get(entry.receiptId) : undefined;
          return note && enteredAt ? [{ id: note.id, accessKey: note.accessKey, emitterCnpj: note.emitterCnpj, issuedAt: note.issuedAt ?? null, totalCents: null,
            receiptId: entry.receiptId, purchaseOrderId: entry.purchaseOrderId, enteredAt }] : [];
        });
      },
      ...(options.now ? { now: options.now } : {}),
    }),
    ...(options.now ? { now: options.now } : {}),
    transaction: <T>(scope: PurchaseScope, work: (tx: unknown) => Promise<T>): Promise<T> => options.receiptBackend.transaction(scope, async (tx) => {
      const snapshot = options.entries.snapshot();
      try {
        return await work(tx);
      } catch (error) {
        options.entries.restore(snapshot);
        throw error;
      }
    }),
  };
}
