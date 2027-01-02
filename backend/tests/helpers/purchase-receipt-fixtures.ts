import { InMemoryStockLedgerRepository, StockLedgerService } from '../../api/src/inventory/ledger/index.js';
import { PurchaseReceiptService } from '../../api/src/purchases/receipts/receipt.service.js';
import { inMemoryReceiptBackend } from '../../api/src/purchases/receipts/receipt.backend.js';
import { BUYER_APPROVER, P, PURCHASE_OTHER_SCOPE, PURCHASE_SCOPE, accessWith, newKey, purchaseFixture } from './purchase-fixtures.js';

import type { EffectiveAccess } from '../../api/src/access-control/access.types.js';
import type { StockMovementRequest } from '../../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseOrderInput, PurchaseScope } from '../../api/src/purchases/purchases.types.js';
import type { ReceiptLineInput, ReceiptPayablePort } from '../../api/src/purchases/receipts/receipt.types.js';

/**
 * F5-C2: cenário SINTETICO do recebimento em memória — o cenário de compras da C1 (`purchaseFixture`) + o razão de
 * estoque em memória da B2 (mesmas regras de escrita) + o recebimento. A prova no Postgres está em
 * `f5-recebimentos.integration.test.ts`.
 */
export const RP = {
  ...P,
  /** Produto com lote e validade. */
  lotProduct: 'b0000000-0000-4000-8000-0000000000d1',
  /** Produto da empresa B (os ids do cadastro em memória são únicos entre empresas). */
  otherProduct: 'b0000000-0000-4000-8000-0000000000e1',
  hiddenUnit: 'd0000000-0000-4000-8000-0000000000f2',
  hiddenLocation: 'c0000000-0000-4000-8000-0000000000f2',
} as const;

/** Estoquista (A1): vê, cria e confere; não aprova. */
export const STOCKKEEPER = accessWith(['view', 'create', 'edit']);
export const RECEIPT_APPROVER = BUYER_APPROVER;

export function receiptFixture(options: { payable?: ReceiptPayablePort<unknown>; today?: string; now?: () => Date } = {}) {
  const base = purchaseFixture(options.now ? { now: options.now } : {});
  const ledgerRepository = new InMemoryStockLedgerRepository();
  const ledger = new StockLedgerService(ledgerRepository, { today: () => options.today ?? '2027-03-10' });
  for (const scope of [PURCHASE_SCOPE, PURCHASE_OTHER_SCOPE]) {
    ledgerRepository.seedLocation(scope, { id: scope === PURCHASE_SCOPE ? P.location : P.otherCompanyLocation, code: 'PRINCIPAL', isDefaultForSales: true });
  }
  ledgerRepository.seedBusinessUnit(PURCHASE_SCOPE, { id: P.unit, code: 'LOJA1', name: 'Loja 1 SINTETICO' });
  ledgerRepository.seedBusinessUnit(PURCHASE_SCOPE, { id: RP.hiddenUnit, code: 'LOJA2', name: 'Loja 2 SINTETICO' });
  ledgerRepository.seedLocation(PURCHASE_SCOPE, { id: P.unitLocation, code: 'UN-LOJA1', businessUnitId: P.unit, isDefaultForSales: true });
  ledgerRepository.seedLocation(PURCHASE_SCOPE, { id: RP.hiddenLocation, code: 'UN-LOJA2', businessUnitId: RP.hiddenUnit, isDefaultForSales: true });
  ledgerRepository.seedProduct(PURCHASE_SCOPE, { productId: P.productA, name: 'Parafuso SINTETICO' });
  ledgerRepository.seedProduct(PURCHASE_SCOPE, { productId: P.productB, name: 'Porca SINTETICO' });
  ledgerRepository.seedProduct(PURCHASE_SCOPE, { productId: P.productC, name: 'Arruela SINTETICO' });
  ledgerRepository.seedProduct(PURCHASE_SCOPE, { productId: RP.lotProduct, name: 'Leite SINTETICO', tracksLots: true, tracksExpiry: true });
  base.backend.references.addProduct(PURCHASE_SCOPE, { id: RP.lotProduct, name: 'Leite SINTETICO', unit: 'UN' })
    .addLocation(PURCHASE_SCOPE, { id: RP.hiddenLocation, businessUnitId: RP.hiddenUnit })
    .addProduct(PURCHASE_OTHER_SCOPE, { id: RP.otherProduct, name: 'Parafuso da B SINTETICO', unit: 'UN' });
  ledgerRepository.seedProduct(PURCHASE_OTHER_SCOPE, { productId: RP.otherProduct, name: 'Parafuso da B SINTETICO' });
  const backend = inMemoryReceiptBackend({ purchases: base.backend, ledgerRepository, ledger });
  backend.catalog.setLotRules(PURCHASE_SCOPE, RP.lotProduct, { tracksLots: true, tracksExpiry: true });
  const receipts = new PurchaseReceiptService({ backend, now: base.now, ...(options.payable ? { payable: options.payable } : {}) });
  const ctx = (actorId: string, access: EffectiveAccess = RECEIPT_APPROVER, extra: { scope?: PurchaseScope; businessUnitIds?: string[] } = {}): PurchaseActorContext =>
    base.ctx(actorId, access, extra);

  /** Pedido aprovado (cria como comprador, aprova como outra pessoa). */
  async function approvedOrder(input: PurchaseOrderInput, scope: PurchaseScope = PURCHASE_SCOPE, businessUnitIds: string[] = []) {
    const creator = ctx('comprador-1', RECEIPT_APPROVER, { scope, businessUnitIds });
    const { order } = await base.orders.create(creator, input, newKey('pedido'));
    await base.orders.submit(creator, order.id);
    const approver = ctx('aprovador-1', RECEIPT_APPROVER, { scope, businessUnitIds });
    const { previewHash } = await base.orders.preview(approver, order.id);
    return (await base.orders.approve(approver, order.id, { previewHash, idempotencyKey: newKey('aprova') })).order;
  }

  /** Saldo inicial pelo razão (entrada de compra fora de pedido). */
  async function stockIn(productId: string, qtyMilli: number, valueCents: number, scope: PurchaseScope = PURCHASE_SCOPE) {
    const request: StockMovementRequest = {
      kind: 'purchase_receipt', productId, locationId: P.location, lotId: null, qtyMilli, valueCents,
      origin: { kind: 'teste', id: newKey('saldo') }, effectKey: newKey('saldo'), reason: 'Saldo inicial SINTETICO',
    };
    return ledgerRepository.transaction((tx) => ledger.post(tx, scope, 'teste', [request]));
  }

  async function sale(productId: string, qtyMilli: number, scope: PurchaseScope = PURCHASE_SCOPE) {
    const request: StockMovementRequest = {
      kind: 'sale_output', productId, locationId: P.location, lotId: null, qtyMilli,
      origin: { kind: 'venda', id: newKey('venda') }, effectKey: newKey('venda'), reason: 'Venda SINTETICO',
    };
    return ledgerRepository.transaction((tx) => ledger.post(tx, scope, 'teste', [request]));
  }

  return { ...base, ledgerRepository, ledger, backend, receipts, ctx, approvedOrder, stockIn, sale };
}

/** Linha do recebimento a partir da linha do pedido (mesma unidade, fator e preço), com a quantidade dada. */
export function lineFrom(orderLine: { id: string; productId: string; purchaseUnit: string; conversionFactor4: number; unitPriceCents: number },
  qtyMilli: number, over: Partial<ReceiptLineInput> = {}): ReceiptLineInput {
  return {
    orderLineId: orderLine.id, productId: orderLine.productId, qtyMilli, purchaseUnit: orderLine.purchaseUnit, conversionFactor4: orderLine.conversionFactor4,
    unitPriceCents: orderLine.unitPriceCents, discountCents: 0, ipiCents: 0, icmsStCents: 0, ...over,
  };
}

export { newKey };
