import { describe, expect, it } from 'vitest';

import { InMemoryPurchasePayableRepository, PurchaseCostUpdateService, PurchasePayableError, costAlertMessage, costRoseMoreThanTenPercent, increaseBp, percentText, unitCostsByProduct }
  from '../api/src/purchases/payables/index.js';
import { BUYER_APPROVER, P, PURCHASE_SCOPE, accessWith } from './helpers/purchase-fixtures.js';
import { confirmedReceipt, payableFixture } from './helpers/purchase-payable-fixtures.js';
import { RP, lineFrom } from './helpers/purchase-receipt-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { PurchaseActorContext } from '../api/src/purchases/purchases.types.js';
import type { ReceiptLine } from '../api/src/purchases/receipts/receipt.types.js';

/*
 * F5-C4 (REQ-F5-012): último custo de compra (`catalog_items.last_purchase_cost_cents`, só exibição) SÓ por recebimento
 * confirmado, com a data do recebimento e sem regredir para um recebimento mais antigo confirmado depois; alerta no sino
 * quando sobe mais de 10 %; o custo MÉDIO não é gravado no catálogo (a tela lê do razão). O gatilho do banco e a data real do
 * recebimento estão em f5-compra-a-pagar.integration.test.ts. Dados SINTETICOS.
 */
function line(productId: string, costCents: number, stockQtyMilli: number, id = `${productId.slice(0, 8)}-linha`): ReceiptLine {
  return {
    id, lineNo: 1, orderLineId: null, productId, qtyMilli: stockQtyMilli, purchaseUnit: 'UN', conversionFactor4: 10_000, stockQtyMilli, unitPriceCents: 0, discountCents: 0, ipiCents: 0,
    icmsStCents: 0, productCents: costCents, costCents, lot: null, stockMovementId: 'mov', lotId: null,
  };
}

function harness() {
  const repository = new InMemoryPurchasePayableRepository({ now: () => new Date('2027-03-10T12:00:00.000Z') });
  repository.addProduct(PURCHASE_SCOPE, P.productA, 'Parafuso SINTETICO').addProduct(PURCHASE_SCOPE, P.productB, 'Porca SINTETICO');
  let n = 0;
  const service = new PurchaseCostUpdateService({ repository, auditTransaction: () => undefined, newId: () => `ab000000-0000-4000-8000-${String(++n).padStart(12, '0')}` });
  const events: AuditEvent[] = [];
  const ctx: PurchaseActorContext = { scope: PURCHASE_SCOPE, actorId: 'comprador-1', access: BUYER_APPROVER, businessUnitIds: [], audit: async (event) => { events.push(event); } };
  return { repository, service, events, ctx };
}

describe('F5-C4: contas do custo de compra', () => {
  it('custo unitário por produto: Σ custo ÷ Σ quantidade do estoque, meio-par; custo zero fica de fora', () => {
    expect(unitCostsByProduct([
      { productId: P.productB, costCents: 1000, stockQtyMilli: 3_000 }, // 333,33… → 333
      { productId: P.productA, costCents: 1250, stockQtyMilli: 5_000 }, { productId: P.productA, costCents: 1250, stockQtyMilli: 5_000 }, // 2500 ÷ 10 = 250
      { productId: P.productC, costCents: 0, stockQtyMilli: 1_000 },
    ])).toEqual([
      { productId: P.productA, costCents: 2500, qtyMilli: 10_000, unitCostCents: 250 },
      { productId: P.productB, costCents: 1000, qtyMilli: 3_000, unitCostCents: 333 },
    ]);
    // 2,5 centavos por unidade: empate vai para o par (2); 3,5 → 4.
    expect(unitCostsByProduct([{ productId: P.productA, costCents: 5, stockQtyMilli: 2_000 }])[0]!.unitCostCents).toBe(2);
    expect(unitCostsByProduct([{ productId: P.productA, costCents: 7, stockQtyMilli: 2_000 }])[0]!.unitCostCents).toBe(4);
  });

  it('alta de mais de 10 % em inteiros (110 % exato não alerta); pontos-base e texto', () => {
    expect(costRoseMoreThanTenPercent(1000, 1100)).toBe(false);
    expect(costRoseMoreThanTenPercent(1000, 1101)).toBe(true);
    expect(costRoseMoreThanTenPercent(0, 999)).toBe(false);
    expect(increaseBp(1000, 1120)).toBe(1200);
    expect(percentText(1200)).toBe('12%');
    expect(percentText(1250)).toBe('12,5%');
    expect(percentText(1205)).toBe('12,05%');
    expect(costAlertMessage('Parafuso SINTETICO', 1200)).toBe('Custo de Parafuso SINTETICO subiu 12%');
  });
});

describe('F5-C4: atualização do último custo (serviço)', () => {
  it('custo subiu 12 %: um alerta (um por recebimento e produto)', async () => {
    const h = harness();
    await h.service.apply(undefined, h.ctx, confirmedReceipt({ id: 'aa000000-0000-4000-8000-000000000001', createdAt: '2027-03-01T10:00:00.000Z', lines: [line(P.productA, 10_000, 10_000)] }));
    const second = confirmedReceipt({ id: 'aa000000-0000-4000-8000-000000000002', createdAt: '2027-03-05T10:00:00.000Z', lines: [line(P.productA, 11_200, 10_000)] });
    const result = await h.service.apply(undefined, h.ctx, second);
    expect(result.alerts).toEqual([{ productId: P.productA, previousCostCents: 1000, newCostCents: 1120, increaseBp: 1200 }]);
    expect(h.repository.product(PURCHASE_SCOPE, P.productA)!.last).toEqual({ costCents: 1120, at: '2027-03-05T10:00:00.000Z', receiptId: second.id });
    // A repetição do mesmo recebimento não grava de novo nem duplica o alerta.
    expect(await h.service.apply(undefined, h.ctx, second)).toEqual({ updated: [], alerts: [] });
    const alerts = await h.repository.listCostAlerts(undefined, PURCHASE_SCOPE, { visibleBusinessUnitIds: 'all', limit: 50 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ productName: 'Parafuso SINTETICO', previousCostCents: 1000, newCostCents: 1120, increaseBp: 1200 });
    // Subiu só 5 %: grava, sem alerta.
    const third = await h.service.apply(undefined, h.ctx, confirmedReceipt({ id: 'aa000000-0000-4000-8000-000000000003', createdAt: '2027-03-06T10:00:00.000Z',
      lines: [line(P.productA, 11_760, 10_000)] }));
    expect(third).toEqual({ updated: [{ productId: P.productA, unitCostCents: 1176, previousCostCents: 1120 }], alerts: [] });
    expect(h.events.map((event) => event.action)).toEqual(['purchases.cost.update', 'purchases.cost.update', 'purchases.cost.update']);
    expect(h.events[1]).toMatchObject({ resource: 'purchase_receipts', recordId: second.id, after: { alerts: [expect.objectContaining({ percent: '12%' })] } });
  });

  it('não regride: um recebimento mais antigo confirmado depois não troca o último custo', async () => {
    const h = harness();
    const newer = confirmedReceipt({ id: 'aa000000-0000-4000-8000-000000000011', createdAt: '2027-03-09T10:00:00.000Z', lines: [line(P.productA, 2000, 1_000)] });
    const older = confirmedReceipt({ id: 'aa000000-0000-4000-8000-000000000010', createdAt: '2027-03-02T10:00:00.000Z', lines: [line(P.productA, 9000, 1_000)] });
    await h.service.apply(undefined, h.ctx, newer);
    expect(await h.service.apply(undefined, h.ctx, older)).toEqual({ updated: [], alerts: [] });
    expect(h.repository.product(PURCHASE_SCOPE, P.productA)!.last).toEqual({ costCents: 2000, at: '2027-03-09T10:00:00.000Z', receiptId: newer.id });
  });

  it('só por recebimento confirmado', async () => {
    const h = harness();
    const error = await h.service.apply(undefined, h.ctx, confirmedReceipt({ status: 'em_conferencia', lines: [line(P.productA, 1000, 1_000)] })).then(() => null, (failure: unknown) => failure);
    // C-01 (triagem O5): erro de domínio (409, mensagem em português), não um `Error` cru que vira 500.
    expect(error).toBeInstanceOf(PurchasePayableError);
    expect(error).toMatchObject({ code: 'PURCHASE_PAYABLE_RECEIPT_NOT_CONFIRMED', statusCode: 409, details: { status: 'em_conferencia' } });
    expect(h.repository.product(PURCHASE_SCOPE, P.productA)!.last).toBeNull();
  });
});

describe('F5-C4: último custo no fluxo do recebimento e leitura para a tela', { timeout: 30_000 }, () => {
  it('custo médio não é gravado no catálogo: o catálogo guarda o último custo de compra; o médio vem do razão', async () => {
    const f = await payableFixture();
    // Saldo anterior: 10,000 a R$ 10,00 (valor 10000) → custo médio 10,00.
    await f.stockIn(P.productA, 10_000, 10_000);
    const order = await f.approvedOrder({ supplierPartyId: P.supplierA, locationId: P.location, lines: [{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 2000 }] });
    const result = await f.manualReceipt({ orderId: order.id, lines: [lineFrom(order.lines[0]!, 10_000)] });
    // Último custo = 20,00 (desta compra); médio = (10000 + 20000) ÷ 20 = 15,00 — e o catálogo NÃO tem 15,00.
    expect(f.repository.product(PURCHASE_SCOPE, P.productA)!.last).toMatchObject({ costCents: 2000, receiptId: result.receipt.id });
    const costs = await f.costs.productCosts(f.ctx('comprador-1'), [P.productA]);
    expect(costs).toEqual({ costVisible: true, items: [{ productId: P.productA, lastPurchaseCostCents: 2000, lastPurchaseAt: result.receipt.createdAt, averageUnitCost: '15.0000' }] });
    // Subiu de 10,00? Não havia último custo de COMPRA antes (o saldo inicial não é compra): nenhum alerta.
    expect((await f.costs.costAlerts(f.ctx('comprador-1'))).items).toEqual([]);
  });

  it('custo só para quem pode ver custo (R-F5-08); alerta recortado pela unidade (membro sem unidade não vê o da unidade; o dono vê)', async () => {
    const f = await payableFixture();
    f.repository.setReceiptUnit('aa000000-0000-4000-8000-000000000021', RP.hiddenUnit);
    const h = new PurchaseCostUpdateService({ repository: f.repository, auditTransaction: () => undefined });
    const ctx = f.ctx('comprador-1');
    await h.apply(undefined, ctx, confirmedReceipt({ id: 'aa000000-0000-4000-8000-000000000020', createdAt: '2027-03-01T10:00:00.000Z', lines: [line(P.productB, 1000, 1_000)] }));
    await h.apply(undefined, ctx, confirmedReceipt({ id: 'aa000000-0000-4000-8000-000000000021', createdAt: '2027-03-02T10:00:00.000Z', businessUnitId: RP.hiddenUnit,
      lines: [line(P.productB, 1500, 1_000)] }));
    const owner = { ...BUYER_APPROVER, isOwner: true };
    expect((await f.costs.costAlerts(f.ctx('dono-1', owner))).items.map((item) => item.message)).toEqual(['Custo de Porca SINTETICO subiu 50%']);
    expect((await f.costs.costAlerts(f.ctx('comprador-1', BUYER_APPROVER, { businessUnitIds: [] }))).items).toEqual([]);
    expect((await f.costs.costAlerts(f.ctx('comprador-1', BUYER_APPROVER, { businessUnitIds: [RP.hiddenUnit] }))).items).toHaveLength(1);
    // Quem vê só os seus não recebe o id do recebimento.
    expect((await f.costs.costAlerts(f.ctx('comprador-1', accessWith(['view'], { ownOnly: true }), { businessUnitIds: [RP.hiddenUnit] }))).items[0]!.receiptId).toBeNull();
    // Sem permissão de ver custo: produtos sem valores e nenhum alerta.
    // Sem purchases.view (só estoque): 403 antes de qualquer leitura.
    const inventoryOnly: EffectiveAccess = { profileId: 'estoque', profileName: 'Estoque SINTETICO', isOwner: false,
      grants: [{ resource: 'inventory', actions: ['view'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    expect(await f.costs.productCosts(f.ctx('x', inventoryOnly), [P.productB]).catch((error: { statusCode?: number }) => error.statusCode)).toBe(403);
    expect(await f.costs.costAlerts(f.ctx('x', inventoryOnly)).catch((error: { statusCode?: number }) => error.statusCode)).toBe(403);
  });
});
