import { FinanceLedgerService } from '../../api/src/finance/ledger/ledger.service.js';
import { inMemoryPurchaseReturnBackend } from '../../api/src/purchases/returns/return.backend.js';
import { FinancePurchaseReturnAdapter } from '../../api/src/purchases/returns/return.finance.js';
import { PurchaseReturnService } from '../../api/src/purchases/returns/return.service.js';
import { P, PURCHASE_SCOPE } from './purchase-fixtures.js';
import { payableFixture } from './purchase-payable-fixtures.js';
import { newKey, receiptFixture } from './purchase-receipt-fixtures.js';

import type { EffectiveAccess } from '../../api/src/access-control/access.types.js';
import type { FinanceActor } from '../../api/src/finance/ledger/ledger.service.js';
import type { PurchaseActorContext } from '../../api/src/purchases/purchases.types.js';
import type { PurchaseReturnLineInput } from '../../api/src/purchases/returns/return.types.js';
import type { ReceiptLineInput } from '../../api/src/purchases/receipts/receipt.types.js';

/**
 * F5-C5: cenário SINTETICO da devolução de compra em memória — o recebimento da C2 (`receiptFixture`: compras, razão de
 * estoque em memória da B2) + a devolução. `returnFinanceFixture` acrescenta a conta a pagar da C4 (`payableFixture`) e a
 * porta financeira da devolução sobre o razão financeiro da F3 em memória. A prova no Postgres está em
 * `f5-devolucao-compra.integration.test.ts`.
 */
export type ReceiptLineSpec = { productId: string; qtyMilli: number; unitPriceCents: number; lot?: ReceiptLineInput['lot'] };

const manualLine = (spec: ReceiptLineSpec): ReceiptLineInput => ({
  orderLineId: null, productId: spec.productId, qtyMilli: spec.qtyMilli, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: spec.unitPriceCents,
  discountCents: 0, ipiCents: 0, icmsStCents: 0, ...(spec.lot ? { lot: spec.lot } : {}),
});

type ReceiptsLike = ReturnType<typeof receiptFixture>['receipts'];

/** Recebimento SEM pedido confirmado (inicia, confere, prévia, confirma com o aceite dos itens não pedidos). */
async function confirmReceipt(receipts: ReceiptsLike, who: PurchaseActorContext, specs: ReceiptLineSpec[], location: string = P.location) {
  const { receipt } = await receipts.start(who, { purchaseOrderId: null, supplierPartyId: P.supplierA, locationId: location }, newKey('rec'));
  await receipts.setLines(who, receipt.id, specs.map(manualLine), receipt.version);
  const preview = await receipts.preview(who, receipt.id);
  return (await receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: preview.pendingDivergenceIds })).receipt;
}

export function returnFixture() {
  const f = receiptFixture();
  const returnsBackend = inMemoryPurchaseReturnBackend(f.backend);
  const returns = new PurchaseReturnService({ backend: returnsBackend, now: f.now });
  const ctx = (actorId: string, access?: EffectiveAccess, extra: { businessUnitIds?: string[] } = {}) => f.ctx(actorId, access, extra);

  /** Recebimento confirmado; no depósito da loja, quem recebe alcança a unidade da loja. */
  async function receipt(specs: ReceiptLineSpec[], location: string = P.location) {
    return confirmReceipt(f.receipts, ctx('comprador-1', undefined, { businessUnitIds: location === P.unitLocation ? [P.unit] : [] }), specs, location);
  }

  /** Prévia e confirmação (mesmas linhas), com uma chave nova. */
  async function returnLines(receiptId: string, lines: PurchaseReturnLineInput[], who: PurchaseActorContext = ctx('aprovador-1'), key = newKey('devolucao')) {
    const preview = await returns.preview(who, { receiptId, lines });
    return returns.confirm(who, { receiptId, lines, previewHash: preview.previewHash, idempotencyKey: key });
  }

  return { ...f, returnsBackend, returns, ctx, receipt, returnLines };
}

export async function returnFinanceFixture() {
  const f = await payableFixture();
  const returnsBackend = inMemoryPurchaseReturnBackend(f.backend);
  const finance = new FinancePurchaseReturnAdapter<unknown>({ ledger: f.payablesBackend.ledger, auditTransaction: () => undefined, now: f.now });
  const returns = new PurchaseReturnService({ backend: returnsBackend, finance, now: f.now });
  const ctx = (actorId: string, access?: EffectiveAccess) => f.ctx(actorId, access);
  const service = new FinanceLedgerService<unknown>({ ...f.payablesBackend.ledger, audit: async () => undefined });
  const financeActor: FinanceActor = { actorId: 'financeiro-1', access: 'system', via: 'api' };

  async function receipt(specs: ReceiptLineSpec[]) {
    return confirmReceipt(f.receipts, ctx('comprador-1'), specs);
  }

  async function returnLines(receiptId: string, lines: PurchaseReturnLineInput[], who: PurchaseActorContext = ctx('aprovador-1')) {
    const preview = await returns.preview(who, { receiptId, lines });
    return { preview, result: await returns.confirm(who, { receiptId, lines, previewHash: preview.previewHash, idempotencyKey: newKey('devolucao') }) };
  }

  /** Paga (com dinheiro, numa conta) `amountCents` da primeira parcela da conta do recebimento. */
  async function pay(payableDocumentId: string, amountCents: number) {
    const account = await f.setup.saveBankAccount(undefined, PURCHASE_SCOPE, { name: 'Conta SINTETICO', kind: 'corrente', openingDate: '2027-01-01', openingBalanceCents: 1_000_000 }, 'financeiro-1');
    const document = (await f.financeLedger.findDocument(undefined, PURCHASE_SCOPE, payableDocumentId))!;
    await service.settle(undefined, financeActor, PURCHASE_SCOPE, { installmentId: document.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: account.id, method: 'pix',
      principalCents: amountCents, source: 'manual', idempotencyKey: newKey('pagamento') });
  }

  return { ...f, returnsBackend, finance, returns, ctx, receipt, returnLines, pay };
}
