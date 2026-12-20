import { InMemoryFinanceLedgerRepository } from '../../api/src/finance/ledger/index.js';
import { InMemoryFinancePartyReader } from '../../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../../api/src/finance/setup/index.js';
import {
  InMemoryPayableNoteStore, InMemoryPurchasePayableRepository, PurchaseCostQueryService, ReceiptNoteLinkService, purchaseReceiptEffects,
} from '../../api/src/purchases/payables/index.js';
import { P, PURCHASE_OTHER_SCOPE, PURCHASE_SCOPE } from './purchase-fixtures.js';
import { EMITTER_CNPJ, KEY_3_ITENS, KEY_CX12, XP, xmlEntryFixture } from './purchase-xml-entry-fixtures.js';

import type { FinanceOrigin } from '../../shared/src/finance.js';
import type { PurchaseReceiptEffects, ReceiptPayableBackend } from '../../api/src/purchases/payables/index.js';
import type { PurchaseScope } from '../../api/src/purchases/purchases.types.js';
import type { ConfirmedReceipt, ReceiptPayablePort } from '../../api/src/purchases/receipts/receipt.types.js';

/**
 * F5-C4: cenário SINTETICO da conta a pagar do recebimento em memória — o da entrada por XML da C3 (`xmlEntryFixture`:
 * compras, razão de estoque, recebimento, notas recebidas com XML) com a PORTA da C4 ligada (`ReceiptPayablePort`), o razão
 * financeiro da F3 em memória (plano padrão de categorias provisionado), as notas recebidas da C4 espelhando as da C3 (a
 * mesma conta nas duas visões) e o último custo no "catálogo" em memória. A prova no Postgres (travas, índices únicos, F4 ×
 * C4 em corrida, gatilhos, RLS) está em `f5-compra-a-pagar.integration.test.ts`.
 */
export const NOTE_THREE_TOTAL_CENTS = 4570;
export const NOTE_CX_TOTAL_CENTS = 12_000;

export async function payableFixture(options: { now?: () => Date } = {}) {
  const now = options.now ?? (() => new Date('2027-03-10T12:00:00.000Z'));
  const setup = new InMemoryFinanceSetupRepository({ now });
  const financeLedger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const holder: { effects?: PurchaseReceiptEffects<unknown> } = {};
  const calls = { ensurePayable: 0, afterConfirm: 0 };
  // A porta é criada antes do cenário da C3 (que monta o recebimento com ela) e aponta para os efeitos da C4 montados logo depois.
  const port: ReceiptPayablePort<unknown> = {
    ensurePayable: (tx, ctx, receipt) => { calls.ensurePayable += 1; return holder.effects!.ensurePayable(tx, ctx, receipt); },
    afterConfirm: (tx, ctx, receipt) => { calls.afterConfirm += 1; return holder.effects!.afterConfirm(tx, ctx, receipt); },
    // FIX-O11A: o caminho inverso (nota com conta da F4 antes do recebimento manual) pela MESMA porta.
    openNotePayables: (tx, scope, input) => holder.effects!.openNotePayables(tx, scope, input),
  };
  const f = xmlEntryFixture({ payable: port });
  const notes = new InMemoryPayableNoteStore(f.documents);
  const repository = new InMemoryPurchasePayableRepository({ now });
  const backend: ReceiptPayableBackend<unknown> = {
    notes, repository,
    ledger: { ledger: financeLedger, setup, parties, savepoint: (tx, work) => work(tx), now },
    auditTransaction: () => undefined,
    provision: async (_tx, scope) => setup.provisionDefaults(scope),
  };
  // FIX-O11A: a porta confere o caminho inverso (nota com conta da F4 antes do recebimento manual) na memória do cenário.
  const effects = purchaseReceiptEffects(backend, { now, openReceipts: f.xmlBackend.openReceipts });
  holder.effects = effects;
  for (const scope of [PURCHASE_SCOPE, PURCHASE_OTHER_SCOPE]) await setup.provisionDefaults(scope);
  parties.add(PURCHASE_SCOPE, { id: P.supplierA, kind: 'pj', documentKind: 'cnpj' }, 'Fornecedor A SINTETICO');
  parties.add(PURCHASE_SCOPE, { id: P.supplierB, kind: 'pj', documentKind: 'cnpj' }, 'Fornecedor B SINTETICO');
  for (const [id, name] of [[P.productA, 'Parafuso SINTETICO'], [P.productB, 'Porca SINTETICO'], [P.productC, 'Arruela SINTETICO'], [XP.productCopo, 'Copo SINTETICO'],
    [XP.lotProduct, 'Leite SINTETICO']] as const) repository.addProduct(PURCHASE_SCOPE, id, name);
  const note = (id: string, accessKey: string, totalCents: number, scope: PurchaseScope = PURCHASE_SCOPE) => notes.add(scope, {
    id, accessKey, model: 'nfe', environment: 'simulacao', status: 'autorizada', manifestationStatus: 'ciencia', emitterCnpj: EMITTER_CNPJ,
    emitterName: 'Fornecedor SINTETICO Ltda', totalCents, issuedOn: '2026-12-08', payableDocumentId: null,
  });
  note(XP.docThree, KEY_3_ITENS, NOTE_THREE_TOTAL_CENTS);
  note(XP.docCx, KEY_CX12, NOTE_CX_TOTAL_CENTS);
  note(XP.docOther, KEY_3_ITENS, NOTE_THREE_TOTAL_CENTS, PURCHASE_OTHER_SCOPE);
  // FIX-O10B: o MESMO recebimento manual em aberto da entrada por XML (memória do cenário).
  const link = new ReceiptNoteLinkService({ backend: { receipts: f.receipts, entries: f.entries, payables: effects.payables, openReceipts: f.xmlBackend.openReceipts } });
  const costs = new PurchaseCostQueryService({ backend: { repository, ledger: f.ledger, transaction: (scope, work) => f.backend.transaction(scope, work) } });

  /** Títulos de uma origem com a referência (as contas que existem para aquele recebimento ou nota). */
  async function documentsOf(origin: FinanceOrigin, originRef: string, scope: PurchaseScope = PURCHASE_SCOPE) {
    const ids = await financeLedger.findDocumentsByOrigin(undefined, scope, [origin], originRef);
    return Promise.all(ids.map(async (id) => (await financeLedger.findDocument(undefined, scope, id))!));
  }

  /** Recebimento confirmado na mão (start → itens → prévia → confirm). */
  async function manualReceipt(input: { orderId?: string | null; lines: Parameters<typeof f.receipts.setLines>[2]; supplierPartyId?: string; locationId?: string },
    who = f.ctx('comprador-1')) {
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: input.orderId ?? null, supplierPartyId: input.supplierPartyId ?? P.supplierA, locationId: input.locationId ?? P.location },
      `inicio-sintetico-${Math.random().toString(36).slice(2, 12)}`);
    await f.receipts.setLines(who, receipt.id, input.lines, receipt.version);
    const preview = await f.receipts.preview(who, receipt.id);
    return f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: `confirma-sintetico-${receipt.id}`, acceptedDivergenceIds: preview.pendingDivergenceIds });
  }

  return { ...f, setup, financeLedger, parties, notes, repository, payablesBackend: backend, effects, port, calls, link, costs, documentsOf, manualReceipt };
}

/** Recebimento confirmado mínimo, para chamar o serviço direto. */
export function confirmedReceipt(over: Partial<ConfirmedReceipt> = {}): ConfirmedReceipt {
  return {
    id: 'aa000000-0000-4000-8000-000000000001', purchaseOrderId: null, supplierPartyId: P.supplierA, locationId: P.location, businessUnitId: null, status: 'confirmado',
    source: 'manual', header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 }, goodsCents: 1000, totalCostCents: 1000, lines: [], divergences: [],
    receivedFiscalDocumentId: null, payableDocumentId: null, version: 3, createdBy: 'comprador-1', createdAt: '2027-03-10T12:00:00.000Z', updatedAt: '2027-03-10T12:00:00.000Z',
    updatedBy: 'comprador-1', confirmedAt: '2027-03-10T12:00:00.000Z', confirmedBy: 'comprador-1', cancelledAt: null, cancelledBy: null, cancelReason: null,
    purchaseOrderNumber: null, paymentTerms: null, ...over,
  };
}
