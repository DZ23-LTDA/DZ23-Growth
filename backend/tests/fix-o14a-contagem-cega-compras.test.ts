import { describe, expect, it } from 'vitest';

import { PurchaseCostQueryService } from '../api/src/purchases/payables/index.js';
import { BUYER_APPROVER, P, accessWith } from './helpers/purchase-fixtures.js';
import { payableFixture } from './helpers/purchase-payable-fixtures.js';
import { RP, newKey, receiptFixture } from './helpers/purchase-receipt-fixtures.js';
import { returnFixture } from './helpers/purchase-return-fixtures.js';
import { XP } from './helpers/purchase-xml-entry-fixtures.js';

import type { AccessAction, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { PurchaseBlindCountsReader } from '../api/src/purchases/purchase-blind-count.js';
import type { ReceiptLineInput } from '../api/src/purchases/receipts/receipt.types.js';

/*
 * FIX-O14A (R3-M-01 e R3-M-02 da revisão independente 3 da F5-J3), em memória. A contagem cega (REQ-F5-025) também vale nas
 * leituras de COMPRAS que derivam do saldo. Enquanto houver contagem cega ativa, quem NÃO aprova inventário (o Estoquista pronto:
 * compras ver/criar/editar e estoque ver/criar/editar; o comprador que aprova compras mas não inventário) não descobre o saldo:
 *   R3-M-01 — prévia da devolução de compra sem o disponível do depósito × lote (nem "insuficiente") e sem os estimados que vêm da
 *             posição; o 409 INVENTORY_INSUFFICIENT_STOCK da confirmação sem o disponível;
 *   R3-M-02 — prévia do recebimento e da entrada por XML sem o custo médio ESTIMADO ((V + c) / (Q + q) deixaria achar Q), o 201 do
 *             confirm sem a posição da empresa e a rota de custos sem o custo médio atual.
 * Quem aprova inventário e o dono veem tudo; sem contagem nada muda; sem a porta das contagens, quem não aprova recebe tudo oculto
 * (falha fechada, como a FIX-O12B). O Postgres (porta real, dz23_app) está em fix-o14a-compras.integration.test.ts. Dados SINTETICOS.
 */
type Blind = Array<{ locationId: string; productIds: string[] | null }>;
const inventory = (actions: AccessAction[]): EffectiveAccess['grants'][number] => ({ resource: 'inventory', actions, ownOnly: false });
/** Estoquista pronto (presets.ts): compras ver/criar/editar e estoque ver/criar/editar, sem aprovar. Vê custo (inventory.edit e purchases.view). */
const ESTOQUISTA = accessWith(['view', 'create', 'edit'], { extra: [inventory(['view', 'create', 'edit'])] });
/** Comprador que aprova COMPRAS mas não inventário. */
const COMPRADOR = BUYER_APPROVER;
/** Quem aprova inventário (e compras): confere a diferença da contagem, vê tudo. */
const CONFERENTE = accessWith(['view', 'create', 'edit', 'delete', 'approve'], { extra: [inventory(['view', 'create', 'edit', 'approve'])] });
const DONO = accessWith([], { owner: true });

const reader = (blind: Blind): PurchaseBlindCountsReader<unknown> => async () => blind;
const manualLine = (productId: string, qtyMilli: number, unitPriceCents: number): ReceiptLineInput => ({
  orderLineId: null, productId, qtyMilli, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents, discountCents: 0, ipiCents: 0, icmsStCents: 0,
});

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message?: string; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; statusCode?: number; message?: string; details?: Record<string, unknown> };
  }
  throw new Error('esperava erro');
}

/** Devolução: recebimento confirmado de 10 parafusos (A) e 4 porcas (B) no depósito principal. */
async function returnScenario() {
  const f = returnFixture();
  const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1_000 }, { productId: P.productB, qtyMilli: 4_000, unitPriceCents: 500 }]);
  const lineOf = (productId: string) => receipt.lines.find((line) => line.productId === productId)!.id;
  const lines = (qtyA = 1, qtyB = 1) => [{ receiptLineId: lineOf(P.productA), qtyMilli: qtyA }, { receiptLineId: lineOf(P.productB), qtyMilli: qtyB }];
  const preview = (access: EffectiveAccess, qtyA = 1) => f.returns.preview(f.ctx('pessoa-1', access), { receiptId: receipt.id, lines: lines(qtyA) });
  const blind = (counts: Blind) => { f.backend.blindCounts = reader(counts); };
  return { ...f, receipt, lineOf, lines, preview, blind };
}

describe('FIX-O14A R3-M-01: prévia da DEVOLUÇÃO de compra durante a contagem cega', { timeout: 30_000 }, () => {
  it('quem não aprova inventário não lê o disponível nem "insuficiente" da linha em contagem no depósito, nem os estimados da posição', async () => {
    const f = await returnScenario();
    f.blind([{ locationId: P.location, productIds: [P.productA] }]);
    const hidden = await f.preview(ESTOQUISTA);
    const lineA = hidden.lines.find((line) => line.productId === P.productA)! as unknown as Record<string, unknown>;
    expect(lineA).toMatchObject({ blindCount: true, qtyMilli: 1, receivedQtyMilli: 10_000, entryValueCents: 10_000 });
    for (const field of ['availableQtyMilli', 'insufficientStock', 'estimatedValueCents', 'estimatedCostDifferenceCents']) expect(lineA[field], field).toBeUndefined();
    expect(hidden.lines.find((line) => line.productId === P.productB)).toMatchObject({ availableQtyMilli: 4_000, insufficientStock: false, estimatedValueCents: expect.any(Number) });
    // Os totais estimados somam o estimado da linha em contagem: saem junto.
    expect(hidden.estimatedValueCents).toBeUndefined();
    expect(hidden.estimatedCostDifferenceCents).toBeUndefined();
    expect(hidden.blindCountActive).toBe(true);
    expect(JSON.stringify(hidden.lines.find((line) => line.productId === P.productA))).not.toMatch(/"available|"insufficient|"estimated/u);

    // Repetir a prévia com outra quantidade não acha o número: a linha continua sem disponível.
    const probe = await f.preview(ESTOQUISTA, 9_999);
    expect((probe.lines[0] as unknown as Record<string, unknown>).insufficientStock).toBeUndefined();

    // Quem aprova inventário e o dono veem; o hash é o mesmo para todos (nada disso entra nele).
    for (const access of [CONFERENTE, DONO]) {
      const seen = await f.preview(access);
      expect(seen.lines.find((line) => line.productId === P.productA)).toMatchObject({ availableQtyMilli: 10_000, insufficientStock: false });
      expect((seen.lines[0] as unknown as Record<string, unknown>).blindCount).toBeUndefined();
      expect(seen.blindCountActive).toBeUndefined();
      expect(typeof seen.estimatedValueCents).toBe('number');
      expect(seen.previewHash).toBe(hidden.previewHash);
    }
  });

  it('o comprador que aprova compras (mas não inventário) também não lê; sem contagem, tudo igual', async () => {
    const f = await returnScenario();
    f.blind([{ locationId: P.location, productIds: null }]);
    const hidden = await f.preview(COMPRADOR);
    for (const line of hidden.lines) expect((line as unknown as Record<string, unknown>).availableQtyMilli).toBeUndefined();
    f.blind([]);
    const plain = await f.preview(COMPRADOR);
    expect(plain.lines.map((line) => line.availableQtyMilli)).toEqual([10_000, 4_000]);
    expect(plain.blindCountActive).toBeUndefined();
  });

  it('contagem só em OUTRO depósito: o disponível deste depósito aparece, mas os estimados da posição da EMPRESA somem', async () => {
    const f = await returnScenario();
    f.blind([{ locationId: RP.hiddenLocation, productIds: [P.productA] }]);
    const preview = await f.preview(ESTOQUISTA);
    const lineA = preview.lines.find((line) => line.productId === P.productA)! as unknown as Record<string, unknown>;
    expect(lineA).toMatchObject({ availableQtyMilli: 10_000, insufficientStock: false, blindCount: true });
    expect(lineA.estimatedValueCents).toBeUndefined();
    expect(preview.estimatedValueCents).toBeUndefined();
  });

  it('falha fechada: sem a porta das contagens cegas, quem não aprova recebe as linhas sem número; quem aprova vê', async () => {
    const f = await returnScenario();
    Reflect.deleteProperty(f.backend, 'blindCounts');
    const hidden = await f.preview(ESTOQUISTA);
    for (const line of hidden.lines) expect((line as unknown as Record<string, unknown>).availableQtyMilli).toBeUndefined();
    expect((await f.preview(CONFERENTE)).lines.map((line) => line.availableQtyMilli)).toEqual([10_000, 4_000]);
  });

  it('o 409 INVENTORY_INSUFFICIENT_STOCK da confirmação sai sem o disponível para quem não aprova inventário (com o número sem contagem)', async () => {
    const f = await returnScenario();
    await f.sale(P.productA, 9_500);
    const who = f.ctx('comprador-1', COMPRADOR);
    const lines = [{ receiptLineId: f.lineOf(P.productA), qtyMilli: 2_000 }];
    const confirm = async () => {
      const preview = await f.returns.preview(who, { receiptId: f.receipt.id, lines });
      return f.returns.confirm(who, { receiptId: f.receipt.id, lines, previewHash: preview.previewHash, idempotencyKey: newKey('devolucao') });
    };
    const plain = await errorOf(confirm());
    expect(plain).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409, details: { availableQtyMilli: 500 } });

    // FIX-O15B (Ruling R-O15B-01): com a contagem no depósito DO RECEBIMENTO, quem não aprova inventário nem tenta (409 da
    // contagem, sem número). O 409 de falta genérico segue provado com o produto em contagem em OUTRO depósito (empresa).
    f.blind([{ locationId: P.location, productIds: [P.productA] }]);
    const refused = await errorOf(confirm());
    expect(refused).toMatchObject({ code: 'INVENTORY_COUNT_IN_PROGRESS', statusCode: 409, details: { locationId: P.location, productIds: [P.productA], blindCount: true } });
    expect(JSON.stringify(refused.details)).not.toMatch(/500/u);

    f.blind([{ locationId: P.unitLocation, productIds: [P.productA] }]);
    const hidden = await errorOf(confirm());
    expect(hidden).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409, details: { blindCount: true, productId: P.productA } });
    expect(hidden.details?.availableQtyMilli).toBeUndefined();
    expect(hidden.message).toMatch(/contagem cega/u);
    expect(JSON.stringify(hidden.details)).not.toMatch(/500/u);
  });
});

describe('FIX-O14A R3-M-02: custo médio ESTIMADO e posição da empresa nas compras durante a contagem cega', { timeout: 30_000 }, () => {
  async function receiptScenario(blind: Blind) {
    const f = receiptFixture();
    await f.stockIn(P.productA, 10_000, 10_000);
    await f.stockIn(P.productB, 4_000, 2_000);
    f.backend.blindCounts = reader(blind);
    const keeper = f.ctx('almoxarife-1', ESTOQUISTA);
    const { receipt } = await f.receipts.start(keeper, { purchaseOrderId: null, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    // Duas linhas do MESMO produto (as duas equações da revisão) e uma de outro produto.
    await f.receipts.setLines(keeper, receipt.id, [manualLine(P.productA, 1_000, 1_000_000), manualLine(P.productA, 1_000, 5_000), manualLine(P.productB, 1_000, 100)], receipt.version);
    return { ...f, receiptId: receipt.id, keeper };
  }

  it('prévia do recebimento: o produto em contagem sai sem o custo médio estimado (as duas linhas); o outro produto e quem aprova veem', async () => {
    const f = await receiptScenario([{ locationId: P.location, productIds: [P.productA] }]);
    const hidden = await f.receipts.preview(f.keeper, f.receiptId);
    const effectsA = hidden.stockEffects.filter((effect) => effect.productId === P.productA);
    expect(effectsA).toHaveLength(2);
    for (const effect of effectsA) {
      expect(effect).toMatchObject({ blindCount: true, qtyMilli: 1_000, valueCents: expect.any(Number) });
      expect(effect.estimatedAverageCost).toBeUndefined();
    }
    expect(hidden.stockEffects.find((effect) => effect.productId === P.productB)).toMatchObject({ estimatedAverageCost: expect.any(String) });
    expect(hidden.blindCountActive).toBe(true);

    for (const access of [CONFERENTE, DONO]) {
      const seen = await f.receipts.preview(f.ctx('conferente-1', access), f.receiptId);
      expect(seen.stockEffects.every((effect) => typeof effect.estimatedAverageCost === 'string')).toBe(true);
      expect(seen.blindCountActive).toBeUndefined();
      expect(seen.previewHash).toBe(hidden.previewHash);
    }
  });

  it('o 201 do confirm de quem não aprova inventário não traz a posição da empresa do produto em contagem; quem aprova recebe', async () => {
    const f = await receiptScenario([{ locationId: RP.hiddenLocation, productIds: [P.productA] }]);
    const preview = await f.receipts.preview(f.keeper, f.receiptId);
    const result = await f.receipts.confirm(f.ctx('comprador-1', COMPRADOR), f.receiptId, { previewHash: preview.previewHash, idempotencyKey: newKey('confirma'),
      acceptedDivergenceIds: preview.pendingDivergenceIds });
    for (const movement of result.movements.filter((item) => item.productId === P.productA)) {
      expect(movement).toMatchObject({ blindCount: true, qtyMilli: 1_000 });
      for (const field of ['companyQtyMilli', 'companyValueCents', 'averageUnitCost']) expect((movement as Record<string, unknown>)[field], field).toBeUndefined();
    }
    expect(result.movements.find((item) => item.productId === P.productB)).toMatchObject({ companyQtyMilli: 5_000, averageUnitCost: expect.any(String) });

    const other = await receiptScenario([{ locationId: P.location, productIds: null }]);
    const otherPreview = await other.receipts.preview(other.keeper, other.receiptId);
    const seen = await other.receipts.confirm(other.ctx('conferente-1', CONFERENTE), other.receiptId, { previewHash: otherPreview.previewHash, idempotencyKey: newKey('confirma'),
      acceptedDivergenceIds: otherPreview.pendingDivergenceIds });
    expect(seen.movements.every((movement) => typeof movement.companyQtyMilli === 'number' && movement.blindCount === undefined)).toBe(true);
  });

  it('contagem do depósito inteiro esconde o estimado de todos; sem contagem nada muda; sem a porta, falha fechada', async () => {
    const whole = await receiptScenario([{ locationId: P.location, productIds: null }]);
    expect((await whole.receipts.preview(whole.keeper, whole.receiptId)).stockEffects.every((effect) => effect.estimatedAverageCost === undefined)).toBe(true);
    const none = await receiptScenario([]);
    const plain = await none.receipts.preview(none.keeper, none.receiptId);
    expect(plain.stockEffects.every((effect) => typeof effect.estimatedAverageCost === 'string')).toBe(true);
    expect(plain.blindCountActive).toBeUndefined();
    Reflect.deleteProperty(none.backend, 'blindCounts');
    expect((await none.receipts.preview(none.keeper, none.receiptId)).stockEffects.every((effect) => effect.estimatedAverageCost === undefined)).toBe(true);
    expect((await none.receipts.preview(none.ctx('dono-1', DONO), none.receiptId)).stockEffects.every((effect) => typeof effect.estimatedAverageCost === 'string')).toBe(true);
  });

  it('prévia da entrada por XML: a linha do produto em contagem sai sem o custo médio estimado; quem aprova inventário vê', async () => {
    const f = await payableFixture();
    f.backend.blindCounts = reader([{ locationId: P.location, productIds: [XP.productCopo] }]);
    const body = { receivedDocumentId: XP.docCx, locationId: P.location, choices: [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000 }] };
    const hidden = await f.xmlEntries.preview(f.ctx('comprador-1', COMPRADOR), body);
    expect(hidden.lines[0]).toMatchObject({ blindCount: true, costCents: 12_000, qtyStockMilli: 24_000 });
    expect(hidden.lines[0]!.estimatedAverageCost).toBeUndefined();
    expect(hidden.blindCountActive).toBe(true);
    const seen = await f.xmlEntries.preview(f.ctx('conferente-1', CONFERENTE), body);
    expect(seen.lines[0]).toMatchObject({ estimatedAverageCost: '5.0000' });
    expect(seen.lines[0]!.blindCount).toBeUndefined();
    expect(seen.previewHash).toBe(hidden.previewHash);
  });

  it('custos de compra: o custo médio atual do produto em contagem some para quem não aprova (o último custo fica); porta nula = falha fechada', async () => {
    const f = await payableFixture();
    await f.manualReceipt({ lines: [manualLine(P.productA, 2_000, 1_500)] });
    const costsWith = (blindCounts: PurchaseBlindCountsReader<unknown> | null) => new PurchaseCostQueryService({ backend: { repository: f.repository, ledger: f.ledger,
      blindCounts, transaction: (scope, work) => f.backend.transaction(scope, work) } });
    const counting = costsWith(reader([{ locationId: P.location, productIds: [P.productA] }]));
    const hidden = await counting.productCosts(f.ctx('comprador-1', COMPRADOR), [P.productA]);
    expect(hidden.items).toEqual([{ productId: P.productA, lastPurchaseCostCents: expect.any(Number), lastPurchaseAt: expect.any(String), blindCount: true }]);
    expect((await counting.productCosts(f.ctx('conferente-1', CONFERENTE), [P.productA])).items[0]).toMatchObject({ averageUnitCost: expect.any(String) });
    expect((await costsWith(reader([])).productCosts(f.ctx('comprador-1', COMPRADOR), [P.productA])).items[0]).toMatchObject({ averageUnitCost: expect.any(String) });
    expect((await costsWith(null).productCosts(f.ctx('comprador-1', COMPRADOR), [P.productA])).items[0]).toMatchObject({ blindCount: true });
  });
});
