import { describe, expect, it, vi } from 'vitest';

import { AccessDeniedError } from '../api/src/access-control/require-access.js';
import { PURCHASE_RETURN_ERRORS } from '../api/src/purchases/returns/return.errors.js';
import { APPROVER, BUYER, OWN_ONLY_BUYER, P, PURCHASE_OTHER_SCOPE, PURCHASE_SCOPE, accessWith } from './helpers/purchase-fixtures.js';
import { RP, newKey } from './helpers/purchase-receipt-fixtures.js';
import { returnFinanceFixture, returnFixture } from './helpers/purchase-return-fixtures.js';

import type * as InventoryLedger from '../api/src/inventory/ledger/index.js';

/*
 * F5-C5 — serviço da devolução de compra sobre o recebimento (C2) e o razão de estoque (B2) em memória (mesmas regras de
 * escrita). Valor pelo CUSTO DA ENTRADA original (`proportionalValue`), limitado ao valor em estoque (`applyValuedOutflow`,
 * ADR-0007 §2.5 (3)); o chamador não manda valor. A prova no Postgres real (gatilhos, RLS, travas, idempotência entre duas
 * conexões, ciclo up → down → up) está em f5-devolucao-compra.integration.test.ts. Dados SINTETICOS.
 */
const PORTUGUESE_FORBIDDEN = /\b(the|is|was|not|already|required|invalid)\b/iu;

/*
 * FIX-O6 C-01: hoje `purchases.view` já dá visão de custo (R-F5-08) e toda resposta da devolução exige `view` (o alcance do
 * recebimento), então ninguém que chega a ver uma devolução está sem custo. Para provar que confirmação, repetição, leitura e
 * lista passam pela MESMA regra da prévia ("o servidor omite"), o teste do C-01 desliga a visão de custo por esta chave
 * (como se a R-F5-08 deixasse de contar `purchases.view`); fora dele, a regra real vale.
 */
const custo = vi.hoisted(() => ({ ocultar: false }));
vi.mock('../api/src/inventory/ledger/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof InventoryLedger>();
  return {
    ...original,
    canViewInventoryCost: (access: Parameters<typeof original.canViewInventoryCost>[0]) => (custo.ocultar ? false : original.canViewInventoryCost(access)),
  };
});

async function errorOf(work: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: Record<string, unknown>; message: string } | null> {
  return work.then(() => null, (error: unknown) => error as { code?: string; statusCode?: number; details?: Record<string, unknown>; message: string });
}

describe('F5-C5: devolução pelo custo da entrada (ADR-0007 §2.5 (3))', () => {
  it('devolução de 5,000 da entrada de R$ 120,00 sai por 6000', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const lineId = receipt.lines[0]!.id;
    const who = f.ctx('aprovador-1');
    const preview = await f.returns.preview(who, { receiptId: receipt.id, lines: [{ receiptLineId: lineId, qtyMilli: 5_000 }] });
    expect(preview).toMatchObject({ receiptId: receipt.id, costVisible: true, estimatedValueCents: 6000, estimatedCostDifferenceCents: 0 });
    expect(preview.lines[0]).toMatchObject({ receiptLineId: lineId, productId: P.productA, receivedQtyMilli: 10_000, alreadyReturnedQtyMilli: 0, qtyMilli: 5_000,
      availableQtyMilli: 10_000, insufficientStock: false, entryValueCents: 12_000, desiredValueCents: 6000, estimatedValueCents: 6000, estimatedCostDifferenceCents: 0 });
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    const result = await f.returns.confirm(who, { receiptId: receipt.id, lines: [{ receiptLineId: lineId, qtyMilli: 5_000 }], previewHash: preview.previewHash, idempotencyKey: newKey('dev') });
    expect(result.replayed).toBe(false);
    expect(result.purchaseReturn).toMatchObject({ receiptId: receipt.id, status: 'confirmada', valueCents: 6000, costDifferenceCents: 0, supplierPartyId: P.supplierA,
      locationId: P.location, financeOutcome: 'sem_financeiro', fiscalNoteStatus: 'pendente_fase_futura', createdBy: 'aprovador-1' });
    expect(result.purchaseReturn.lines).toEqual([expect.objectContaining({ receiptLineId: lineId, qtyMilli: 5_000, valueCents: 6000, costDifferenceCents: 0 })]);
    expect(result.fiscalNote).toMatchObject({ status: 'pendente_fase_futura', available: false });
    expect(result.fiscalNote.message).toContain('fase futura');
    const movement = f.ledgerRepository.movements(PURCHASE_SCOPE).at(-1)!;
    // O razão grava a saída com sinal: −5,000 e −6000, devolvendo o purchase_receipt da linha.
    expect(movement).toMatchObject({ kind: 'purchase_return', valueCents: -6000, qtyMilli: -5_000, locationId: P.location,
      effectKey: `purchase-return:${result.purchaseReturn.id}:${result.purchaseReturn.lines[0]!.id}` });
    expect(result.purchaseReturn.lines[0]!.stockMovementId).toBe(movement.id);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 5_000, valueCents: 6000 });
    expect(f.events.map((event) => event.action)).toContain('purchases.return.confirm');
  });

  it('devolver mais do que o recebido → 422 (nada sai do estoque)', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const line = { receiptLineId: receipt.lines[0]!.id, qtyMilli: 10_001 };
    const refused = await errorOf(f.returns.preview(f.ctx('aprovador-1'), { receiptId: receipt.id, lines: [line] }));
    expect(refused).toMatchObject({ code: 'PURCHASE_RETURN_EXCEEDS_RECEIVED', statusCode: 422 });
    expect(refused!.details).toMatchObject({ receiptLineId: line.receiptLineId, receivedQtyMilli: 10_000, alreadyReturnedQtyMilli: 0, requestedQtyMilli: 10_001 });
    // Depois de 6,000 devolvidos, sobram 4,000: 4,001 é recusado.
    await f.returnLines(receipt.id, [{ receiptLineId: line.receiptLineId, qtyMilli: 6_000 }]);
    const again = await errorOf(f.returns.preview(f.ctx('aprovador-1'), { receiptId: receipt.id, lines: [{ receiptLineId: line.receiptLineId, qtyMilli: 4_001 }] }));
    expect(again).toMatchObject({ code: 'PURCHASE_RETURN_EXCEEDS_RECEIVED', statusCode: 422 });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE).filter((row) => row.kind === 'purchase_return')).toHaveLength(1);
  });

  it('três devoluções parciais somam o valor da entrada (a última leva o resto)', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const lineId = receipt.lines[0]!.id;
    // 12000 × 3,333 / 10,000 = 3999,6 → 4000 (meio-par); a terceira completa a quantidade e leva o resto exato (4000).
    const values: number[] = [];
    for (const qty of [3_333, 3_333, 3_334]) values.push((await f.returnLines(receipt.id, [{ receiptLineId: lineId, qtyMilli: qty }])).purchaseReturn.valueCents);
    expect(values).toEqual([4000, 4000, 4000]);
    expect(values.reduce((sum, value) => sum + value, 0)).toBe(12_000);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 0, valueCents: 0 });
    const list = await f.returns.list(f.ctx('aprovador-1'), { receiptId: receipt.id });
    expect(list.items.map((item) => item.valueCents).sort()).toEqual([4000, 4000, 4000]);
    expect(list.total).toBe(3);
  });

  it('valor da posição menor que o desejado: sai o que há em valor e grava cost_difference_cents', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]); // 10 a R$ 12,00 = 12000
    await f.stockIn(P.productA, 10_000, 2000); // 10 a R$ 2,00: posição 20,000 por 14000 (médio R$ 7,00)
    await f.sale(P.productA, 12_000); // sai 12 × R$ 7,00 = 8400 → posição 8,000 por 5600
    const lineId = receipt.lines[0]!.id;
    const preview = await f.returns.preview(f.ctx('aprovador-1'), { receiptId: receipt.id, lines: [{ receiptLineId: lineId, qtyMilli: 5_000 }] });
    // Desejado pelo custo da entrada: 6000; a posição tem 5600 (não zera: sobram 3,000) → sai 5600, diferença +400 (estimada).
    expect(preview.lines[0]).toMatchObject({ desiredValueCents: 6000, estimatedValueCents: 5600, estimatedCostDifferenceCents: 400 });
    const result = await f.returns.confirm(f.ctx('aprovador-1'), { receiptId: receipt.id, lines: [{ receiptLineId: lineId, qtyMilli: 5_000 }], previewHash: preview.previewHash,
      idempotencyKey: newKey('dev') });
    expect(result.purchaseReturn).toMatchObject({ valueCents: 5600, costDifferenceCents: 400 });
    expect(result.purchaseReturn.lines[0]).toMatchObject({ valueCents: 5600, costDifferenceCents: 400 });
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 3_000, valueCents: 0 });
  });

  it('devolução que zera o saldo leva todo o valor da posição (diferença negativa)', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]); // 12000
    await f.stockIn(P.productA, 10_000, 20_000); // posição 20,000 por 32000 (médio R$ 16,00)
    await f.sale(P.productA, 15_000); // sai 24000 → posição 5,000 por 8000
    const lineId = receipt.lines[0]!.id;
    const result = await f.returnLines(receipt.id, [{ receiptLineId: lineId, qtyMilli: 5_000 }]);
    // Desejado 6000; zera a posição → sai o valor inteiro (8000), diferença 6000 − 8000 = −2000.
    expect(result.purchaseReturn).toMatchObject({ valueCents: 8000, costDifferenceCents: -2000 });
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 0, valueCents: 0 });
  });

  it('devolver quantidade que já saiu por venda → 409 INVENTORY_INSUFFICIENT_STOCK (a prévia avisa)', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    await f.sale(P.productA, 8_000); // sobram 2,000
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 5_000 }];
    const preview = await f.returns.preview(f.ctx('aprovador-1'), { receiptId: receipt.id, lines });
    expect(preview.lines[0]).toMatchObject({ availableQtyMilli: 2_000, insufficientStock: true });
    const refused = await errorOf(f.returns.confirm(f.ctx('aprovador-1'), { receiptId: receipt.id, lines, previewHash: preview.previewHash, idempotencyKey: newKey('dev') }));
    expect(refused).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409 });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE).filter((row) => row.kind === 'purchase_return')).toEqual([]);
    expect((await f.returns.list(f.ctx('aprovador-1'), { receiptId: receipt.id })).items).toEqual([]);
  });

  it('produto com lote: sai do lote que entrou pelo recebimento', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: RP.lotProduct, qtyMilli: 4_000, unitPriceCents: 500, lot: { code: 'L-C5', expiresOn: '2027-12-31' } }]);
    const lotId = receipt.lines[0]!.lotId;
    expect(lotId).toEqual(expect.any(String));
    const result = await f.returnLines(receipt.id, [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }]);
    expect(result.purchaseReturn.lines[0]).toMatchObject({ lotId, valueCents: 500 });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE).at(-1)).toMatchObject({ kind: 'purchase_return', lotId });
  });
});

describe('F5-C5: idempotência, prévia e situação', () => {
  it('confirmar duas vezes devolve uma vez (mesma chave → replayed; outro corpo → 409)', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 2_000 }];
    const who = f.ctx('aprovador-1');
    const preview = await f.returns.preview(who, { receiptId: receipt.id, lines });
    const body = { receiptId: receipt.id, lines, previewHash: preview.previewHash, idempotencyKey: newKey('dev') };
    const first = await f.returns.confirm(who, body);
    const second = await f.returns.confirm(who, body);
    expect(second).toMatchObject({ replayed: true, purchaseReturn: { id: first.purchaseReturn.id, valueCents: 2400 } });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE).filter((row) => row.kind === 'purchase_return')).toHaveLength(1);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 8_000, valueCents: 9600 });
    const conflict = await errorOf(f.returns.confirm(who, { ...body, lines: [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }] }));
    expect(conflict).toMatchObject({ code: 'PURCHASE_RETURN_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    // Duas confirmações AO MESMO TEMPO com a mesma chave: uma devolve, a outra repete o resultado.
    const preview2 = await f.returns.preview(who, { receiptId: receipt.id, lines });
    const body2 = { receiptId: receipt.id, lines, previewHash: preview2.previewHash, idempotencyKey: newKey('dev') };
    const both = await Promise.all([f.returns.confirm(who, body2), f.returns.confirm(who, body2)]);
    expect(both.map((item) => item.replayed).sort()).toEqual([false, true]);
    expect(both[0].purchaseReturn.id).toBe(both[1].purchaseReturn.id);
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE).filter((row) => row.kind === 'purchase_return')).toHaveLength(2);
  });

  it('prévia velha → 409 PURCHASE_RETURN_PREVIEW_STALE (outra devolução da mesma linha entrou no meio)', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 2_000 }];
    const old = await f.returns.preview(f.ctx('aprovador-1'), { receiptId: receipt.id, lines });
    await f.returnLines(receipt.id, [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }], f.ctx('aprovador-2'));
    const stale = await errorOf(f.returns.confirm(f.ctx('aprovador-1'), { receiptId: receipt.id, lines, previewHash: old.previewHash, idempotencyKey: newKey('dev') }));
    expect(stale).toMatchObject({ code: 'PURCHASE_RETURN_PREVIEW_STALE', statusCode: 409 });
    // Hash de outra quantidade também é velho; uma venda no meio NÃO invalida (o valor é estimado, fora do hash).
    const fresh = await f.returns.preview(f.ctx('aprovador-1'), { receiptId: receipt.id, lines });
    await f.sale(P.productA, 1_000);
    const done = await f.returns.confirm(f.ctx('aprovador-1'), { receiptId: receipt.id, lines, previewHash: fresh.previewHash, idempotencyKey: newKey('dev') });
    expect(done.purchaseReturn.valueCents).toBe(2400);
    const other = await errorOf(f.returns.confirm(f.ctx('aprovador-1'), { receiptId: receipt.id, lines: [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 500 }],
      previewHash: fresh.previewHash, idempotencyKey: newKey('dev') }));
    expect(other).toMatchObject({ code: 'PURCHASE_RETURN_PREVIEW_STALE' });
  });

  it('recebimento não confirmado → 409; linha de outro recebimento ou repetida → 422; corpo fora do formato → 422', async () => {
    const f = returnFixture();
    const who = f.ctx('aprovador-1');
    const { receipt: draft } = await f.receipts.start(f.ctx('comprador-1'), { purchaseOrderId: null, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    expect(await errorOf(f.returns.preview(who, { receiptId: draft.id, lines: [{ receiptLineId: draft.id, qtyMilli: 1_000 }] })))
      .toMatchObject({ code: 'PURCHASE_RETURN_RECEIPT_NOT_CONFIRMED', statusCode: 409 });
    const a = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const b = await f.receipt([{ productId: P.productB, qtyMilli: 10_000, unitPriceCents: 100 }]);
    expect(await errorOf(f.returns.preview(who, { receiptId: a.id, lines: [{ receiptLineId: b.lines[0]!.id, qtyMilli: 1_000 }] })))
      .toMatchObject({ code: 'PURCHASE_RETURN_LINE_INVALID', statusCode: 422 });
    expect(await errorOf(f.returns.preview(who, { receiptId: a.id, lines: [{ receiptLineId: a.lines[0]!.id, qtyMilli: 1_000 }, { receiptLineId: a.lines[0]!.id, qtyMilli: 1_000 }] })))
      .toMatchObject({ code: 'PURCHASE_RETURN_INVALID', statusCode: 422 });
    for (const lines of [[], [{ receiptLineId: a.lines[0]!.id, qtyMilli: 0 }], [{ receiptLineId: a.lines[0]!.id, qtyMilli: 1.5 }], [{ receiptLineId: 'x', qtyMilli: 1 }]]) {
      expect(await errorOf(f.returns.preview(who, { receiptId: a.id, lines })), JSON.stringify(lines)).toMatchObject({ code: 'PURCHASE_RETURN_INVALID', statusCode: 422 });
    }
    expect(await errorOf(f.returns.confirm(who, { receiptId: a.id, lines: [{ receiptLineId: a.lines[0]!.id, qtyMilli: 1_000 }], previewHash: 'x', idempotencyKey: newKey('dev') })))
      .toMatchObject({ code: 'PURCHASE_RETURN_INVALID' });
    expect(await errorOf(f.returns.confirm(who, { receiptId: a.id, lines: [{ receiptLineId: a.lines[0]!.id, qtyMilli: 1_000 }], previewHash: 'a'.repeat(64), idempotencyKey: 'curta' })))
      .toMatchObject({ code: 'PURCHASE_RETURN_INVALID' });
  });
});

describe('F5-C5: acesso (purchases.approve confirma; alcance pelo recebimento)', () => {
  it('sem purchases.approve → 403 antes de ler o recebimento; quem só vê faz a prévia', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }];
    const viewer = f.ctx('leitor-1', accessWith(['view']));
    const preview = await f.returns.preview(viewer, { receiptId: receipt.id, lines });
    const denied = await errorOf(f.returns.confirm(f.ctx('comprador-2', BUYER), { receiptId: receipt.id, lines, previewHash: preview.previewHash, idempotencyKey: newKey('dev') }));
    expect(denied).toBeInstanceOf(AccessDeniedError);
    // Mesmo com recebimento inexistente: 403 primeiro (nunca revela existência para quem não pode).
    const deniedFirst = await errorOf(f.returns.confirm(f.ctx('comprador-2', BUYER), { receiptId: '00000000-0000-4000-8000-00000000dead', lines, previewHash: preview.previewHash,
      idempotencyKey: newKey('dev') }));
    expect(deniedFirst).toBeInstanceOf(AccessDeniedError);
    const done = await f.returns.confirm(f.ctx('aprovador-1', APPROVER), { receiptId: receipt.id, lines, previewHash: preview.previewHash, idempotencyKey: newKey('dev') });
    expect(done.purchaseReturn.valueCents).toBe(1200);
    expect(await errorOf(f.returns.preview(f.ctx('estoque-1', { ...accessWith([]), grants: [{ resource: 'inventory', actions: ['view', 'edit'], ownOnly: false }] }),
      { receiptId: receipt.id, lines }))).toBeInstanceOf(AccessDeniedError);
  });

  it('quem confirma só com approve (sem custo) não recebe valores de custo', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }];
    const preview = await f.returns.preview(f.ctx('aprovador-1'), { receiptId: receipt.id, lines });
    // Só `approve`, sem `view`: o recebimento está fora do alcance → 404 antes de qualquer valor (nada de custo vaza).
    expect(await errorOf(f.returns.confirm(f.ctx('aprovador-2', accessWith(['approve'])), { receiptId: receipt.id, lines, previewHash: preview.previewHash,
      idempotencyKey: newKey('dev') }))).toMatchObject({ code: 'PURCHASE_RETURN_RECEIPT_NOT_FOUND', statusCode: 404 });

    const COST = ['valueCents', 'costDifferenceCents', 'abatedCents', 'supplierCreditCents'];
    const LINE_COST = ['valueCents', 'costDifferenceCents'];
    const semCusto = (view: Record<string, unknown> & { lines: Array<Record<string, unknown>> }, label: string) => {
      for (const field of COST) expect(view, `${label}: ${field}`).not.toHaveProperty(field);
      for (const line of view.lines) for (const field of LINE_COST) expect(line, `${label} (linha): ${field}`).not.toHaveProperty(field);
      expect(view.lines).toHaveLength(1);
    };
    custo.ocultar = true;
    try {
      const who = f.ctx('aprovador-1', APPROVER);
      const hidden = await f.returns.preview(who, { receiptId: receipt.id, lines });
      expect(hidden).toMatchObject({ costVisible: false });
      expect(hidden).not.toHaveProperty('estimatedValueCents');
      const body = { receiptId: receipt.id, lines, previewHash: hidden.previewHash, idempotencyKey: newKey('dev') };
      const confirmed = await f.returns.confirm(who, body);
      semCusto(confirmed.purchaseReturn as never, 'confirmação');
      const replayed = await f.returns.confirm(who, body);
      expect(replayed.replayed).toBe(true);
      semCusto(replayed.purchaseReturn as never, 'repetição');
      semCusto(await f.returns.get(who, confirmed.purchaseReturn.id) as never, 'leitura');
      const listed = await f.returns.list(who, {});
      expect(listed.items).toHaveLength(1);
      semCusto(listed.items[0] as never, 'lista');
      // O que não é custo continua na resposta.
      expect(confirmed.purchaseReturn).toMatchObject({ status: 'confirmada', receiptId: receipt.id, financeOutcome: 'sem_financeiro' });
      expect(confirmed.purchaseReturn.lines[0]).toMatchObject({ receiptLineId: lines[0]!.receiptLineId, qtyMilli: 1_000 });
    } finally {
      custo.ocultar = false;
    }
    // Com a visão de custo (o dono, ou a regra real da R-F5-08), os valores voltam.
    const owner = f.ctx('dono-1', accessWith(['view'], { owner: true }));
    const [item] = (await f.returns.list(owner, {})).items;
    expect(item).toMatchObject({ valueCents: 1200, costDifferenceCents: 0, abatedCents: 0, supplierCreditCents: 0 });
    expect(await f.returns.get(owner, item!.id)).toMatchObject({ valueCents: 1200, lines: [expect.objectContaining({ valueCents: 1200, costDifferenceCents: 0 })] });
  });

  it('recebimento de outra empresa, de unidade fora do alcance ou de outro dono com "só os seus" → 404 igual ao inexistente', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }];
    const missing = await errorOf(f.returns.preview(f.ctx('aprovador-1'), { receiptId: '00000000-0000-4000-8000-00000000dead', lines }));
    expect(missing).toMatchObject({ code: 'PURCHASE_RETURN_RECEIPT_NOT_FOUND', statusCode: 404 });
    const otherCompany = await errorOf(f.returns.preview({ ...f.ctx('aprovador-1'), scope: PURCHASE_OTHER_SCOPE }, { receiptId: receipt.id, lines }));
    expect(otherCompany).toMatchObject({ code: 'PURCHASE_RETURN_RECEIPT_NOT_FOUND', statusCode: 404 });
    const ownOnly = await errorOf(f.returns.preview(f.ctx('vendedor-1', OWN_ONLY_BUYER), { receiptId: receipt.id, lines }));
    expect(ownOnly).toMatchObject({ code: 'PURCHASE_RETURN_RECEIPT_NOT_FOUND', statusCode: 404 });
    expect(ownOnly!.message).toBe(missing!.message);
  });

  it('membro sem unidade não vê a devolução de recebimento de unidade (lista vazia = só sem unidade, nunca "sem filtro")', async () => {
    const f = returnFixture();
    const unitReceipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }], P.unitLocation);
    const plain = await f.receipt([{ productId: P.productB, qtyMilli: 10_000, unitPriceCents: 100 }]);
    const fromUnit = await f.returnLines(unitReceipt.id, [{ receiptLineId: unitReceipt.lines[0]!.id, qtyMilli: 1_000 }], f.ctx('aprovador-1', undefined, { businessUnitIds: [P.unit] }));
    expect(fromUnit.purchaseReturn.businessUnitId).toBe(P.unit);
    await f.returnLines(plain.id, [{ receiptLineId: plain.lines[0]!.id, qtyMilli: 1_000 }]);
    const noUnit = f.ctx('aprovador-1', undefined, { businessUnitIds: [] });
    expect(await errorOf(f.returns.get(noUnit, fromUnit.purchaseReturn.id))).toMatchObject({ code: 'PURCHASE_RETURN_NOT_FOUND', statusCode: 404 });
    expect(await errorOf(f.returns.preview(noUnit, { receiptId: unitReceipt.id, lines: [{ receiptLineId: unitReceipt.lines[0]!.id, qtyMilli: 1_000 }] })))
      .toMatchObject({ code: 'PURCHASE_RETURN_RECEIPT_NOT_FOUND' });
    const listed = await f.returns.list(noUnit, {});
    expect(listed.items.map((item) => item.businessUnitId)).toEqual([null]);
    const withUnit = await f.returns.list(f.ctx('aprovador-1', undefined, { businessUnitIds: [P.unit] }), {});
    expect(withUnit.items).toHaveLength(2);
    const owner = await f.returns.list(f.ctx('dono-1', accessWith(['view'], { owner: true })), {});
    expect(owner.items).toHaveLength(2);
  });

  it('"só os seus" na lista: quem vê só os seus vê as devoluções que criou; leituras em ordem estável (created_at, id)', async () => {
    const f = returnFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    for (const qty of [1_000, 1_000, 1_000]) await f.returnLines(receipt.id, [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: qty }]);
    const mine = await f.returns.list(f.ctx('vendedor-1', OWN_ONLY_BUYER), {});
    expect(mine).toMatchObject({ items: [], partial: true });
    const all = await f.returns.list(f.ctx('aprovador-1'), {});
    const again = await f.returns.list(f.ctx('aprovador-1'), {});
    // Mesmo instante (relógio fixo): o desempate pelo id mantém a ordem.
    expect(all.items.map((item) => item.id)).toEqual(again.items.map((item) => item.id));
    expect(all.items.map((item) => item.id)).toEqual([...all.items.map((item) => item.id)].sort().reverse());
  });
});

describe('F5-C5: efeito no título (porta financeira sobre a F3)', () => {
  it('abate a parcela em aberto pela porta da F3 pelo valor efetivo', async () => {
    const f = await returnFinanceFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    expect(receipt.payableDocumentId).toEqual(expect.any(String));
    await f.sale(P.productA, 2_000); // posição 8,000 por 9600: a devolução de 5,000 sai por 6000 (não zera)
    const { preview, result } = await f.returnLines(receipt.id, [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 5_000 }]);
    expect(preview.finance).toMatchObject({ payableDocumentId: receipt.payableDocumentId, financeWired: true, estimatedAbatementCents: 6000, estimatedSupplierCreditCents: 0 });
    expect(result.purchaseReturn).toMatchObject({ valueCents: 6000, financeOutcome: 'abatimento', abatedCents: 6000, supplierCreditCents: 0, creditDocumentId: null,
      payableDocumentId: receipt.payableDocumentId });
    const payable = (await f.financeLedger.findDocument(undefined, PURCHASE_SCOPE, receipt.payableDocumentId!))!;
    expect(payable.installments[0]).toMatchObject({ amountCents: 12_000, paidCents: 6000 });
    const settlements = await f.financeLedger.listSettlementsBySource(undefined, PURCHASE_SCOPE, 'devolucao', result.purchaseReturn.id);
    expect(settlements).toEqual([expect.objectContaining({ kind: 'baixa', principalCents: 6000, bankAccountId: null, source: 'devolucao' })]);
  });

  it('conta já paga vira crédito do fornecedor (título a receber); paga em parte: abate o aberto e o resto vira crédito', async () => {
    const f = await returnFinanceFixture();
    const paid = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    await f.pay(paid.payableDocumentId!, 12_000);
    const { preview, result } = await f.returnLines(paid.id, [{ receiptLineId: paid.lines[0]!.id, qtyMilli: 5_000 }]);
    expect(preview.finance).toMatchObject({ estimatedAbatementCents: 0, estimatedSupplierCreditCents: 6000 });
    expect(result.purchaseReturn).toMatchObject({ financeOutcome: 'credito_fornecedor', abatedCents: 0, supplierCreditCents: 6000, creditDocumentId: expect.any(String) });
    const credit = (await f.financeLedger.findDocument(undefined, PURCHASE_SCOPE, result.purchaseReturn.creditDocumentId!))!;
    expect(credit.document).toMatchObject({ direction: 'receber', origin: 'compra', originRef: result.purchaseReturn.id, partyId: P.supplierA, totalCents: 6000, status: 'ativo' });

    const partial = await f.receipt([{ productId: P.productB, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    await f.pay(partial.payableDocumentId!, 10_000); // aberto: 2000
    const mixed = (await f.returnLines(partial.id, [{ receiptLineId: partial.lines[0]!.id, qtyMilli: 5_000 }])).result;
    expect(mixed.purchaseReturn).toMatchObject({ valueCents: 6000, financeOutcome: 'misto', abatedCents: 2000, supplierCreditCents: 4000 });
    const after = (await f.financeLedger.findDocument(undefined, PURCHASE_SCOPE, partial.payableDocumentId!))!;
    expect(after.installments[0]).toMatchObject({ paidCents: 12_000, status: 'paga' });
  });

  it('a repetição (mesma chave) não lança o financeiro de novo', async () => {
    const f = await returnFinanceFixture();
    const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }];
    const who = f.ctx('aprovador-1');
    const preview = await f.returns.preview(who, { receiptId: receipt.id, lines });
    const body = { receiptId: receipt.id, lines, previewHash: preview.previewHash, idempotencyKey: newKey('dev') };
    const first = await f.returns.confirm(who, body);
    const again = await f.returns.confirm(who, body);
    expect(again.replayed).toBe(true);
    expect(await f.financeLedger.listSettlementsBySource(undefined, PURCHASE_SCOPE, 'devolucao', first.purchaseReturn.id)).toHaveLength(1);
    expect((await f.financeLedger.findDocument(undefined, PURCHASE_SCOPE, receipt.payableDocumentId!))!.installments[0]!.paidCents).toBe(1200);
  });
});

describe('F5-C5: erros em português', () => {
  it('toda mensagem tem a próxima ação, sem inglês', () => {
    for (const [code, entry] of Object.entries(PURCHASE_RETURN_ERRORS)) {
      expect(entry.message, code).not.toMatch(PORTUGUESE_FORBIDDEN);
      expect(entry.message.length, code).toBeGreaterThan(30);
      expect([404, 409, 422]).toContain(entry.status);
    }
  });
});
