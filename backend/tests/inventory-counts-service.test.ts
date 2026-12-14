import { describe, expect, it } from 'vitest';

import { InMemoryInventoryReconciliationSource, findDivergences, surplusValueCents } from '../api/src/inventory/ledger/index.js';
import {
  COUNT_STATUSES, INVENTORY_COUNT_ERROR_CODES, InventoryCountService, countInventoryApprovers, countMovementRequests, countPreviewHash, countView, inMemoryCountBackend,
} from '../api/src/inventory/counts/index.js';
import { surplusValue } from '../shared/src/inventory-math.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { CountAccess, InMemoryCountBackend, InventoryCount } from '../api/src/inventory/counts/index.js';

/*
 * F5-B5 (plano: Tarefa B5; ADR-0007 §2.6 (2), §2.9 T1, §2.10; R-F5-04, R-F5-08): inventário com contagem cega e ajuste
 * aprovado, em memória (o Postgres real fica em f5-inventario.integration.test.ts).
 *   - abrir grava o RETRATO do saldo do depósito × lote naquele instante (snapshot) e a marca do razão;
 *   - contar: quem conta não recebe o saldo esperado (contagem cega) nem custo; duas pessoas no mesmo item → a segunda 409
 *     (recontagem explícita com `recountOf`); a mesma pessoa repetindo o mesmo número → repetição;
 *   - revisar: diferença = contado − (snapshot ± movimentos entre o snapshot e o instante em que o ITEM foi contado) — venda
 *     durante a contagem não vira falta; valor ESTIMADO ao custo médio atual FORA do previewHash;
 *   - aprovar (`inventory.approve`, T1 = a contagem): ajustes `count_adjustment` pelo razão numa transação, valor REAL
 *     calculado pelo razão (falta pelo médio; sobra pelo médio atual ou, com saldo zero, pelo último médio), idempotente.
 * Dados SINTETICOS.
 */
const scope = { tenantId: 'tenant-b5', companyId: 'empresa-b5' };
const OTHER = { tenantId: 'tenant-b5', companyId: 'empresa-b5-outra' };
const P = '10000000-0000-4000-8000-0000000000b1';
const Q = '10000000-0000-4000-8000-0000000000b2';
const LOTTED = '10000000-0000-4000-8000-0000000000b3';
const PLAIN_LOT = '10000000-0000-4000-8000-0000000000b4';
const MAIN = '20000000-0000-4000-8000-0000000000b1';
const BACK = '20000000-0000-4000-8000-0000000000b2';
const HIDDEN = '20000000-0000-4000-8000-0000000000b3';
const FOREIGN = '20000000-0000-4000-8000-0000000000bf';
const LOT_A = '30000000-0000-4000-8000-0000000000b1';
const LOT_B = '30000000-0000-4000-8000-0000000000b2';
const UNIT_HIDDEN = '22222222-2222-4222-8222-222222222222';
const MISSING = '99999999-9999-4999-8999-999999999999';
const KEY = (label: string) => `chave-b5-servico-${label}-0123456789`;
const COUNTER = 'estoquista-1';
const COUNTER_2 = 'estoquista-2';
const APPROVER = 'gerente-1';

type Failure = { code?: string; message: string; statusCode?: number; details?: Record<string, unknown> };
const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as Failure);

function fixture() {
  const backend: InMemoryCountBackend = inMemoryCountBackend();
  const { memory } = backend;
  memory.seedProduct(scope, { productId: P, name: 'Caneta azul' });
  memory.seedProduct(scope, { productId: Q, name: 'Lápis' });
  memory.seedProduct(scope, { productId: LOTTED, name: 'Iogurte', tracksLots: true, tracksExpiry: true });
  memory.seedProduct(scope, { productId: PLAIN_LOT, name: 'Parafuso por lote', tracksLots: true, tracksExpiry: false });
  memory.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  memory.seedLocation(scope, { id: BACK, code: 'FUNDOS' });
  memory.seedLocation(scope, { id: HIDDEN, code: 'UN-LOJA2', businessUnitId: UNIT_HIDDEN });
  memory.seedLocation(OTHER, { id: FOREIGN, code: 'PRINCIPAL' });
  memory.seedLot(scope, { id: LOT_A, productId: LOTTED, code: 'L-A', expiresOn: '2027-01-31' });
  memory.seedLot(scope, { id: LOT_B, productId: LOTTED, code: 'L-B', expiresOn: '2027-03-31' });
  const service = new InventoryCountService<unknown>(backend);
  const events: AuditEvent[] = [];
  const ctx = (actorId: string, at = scope): InventoryActorContext => ({ scope: at, actorId, audit: async (event) => { events.push(event); } });
  const post = (requests: StockMovementRequest[]) => backend.transaction(scope, (tx) => backend.ledger.post(tx, scope, 'semeio', requests));
  let seq = 0;
  const entry = (productId: string, qtyMilli: number, valueCents: number, extra: Partial<StockMovementRequest> = {}): StockMovementRequest => {
    seq += 1;
    return {
      kind: 'purchase_receipt', productId, locationId: MAIN, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: `e-${seq}` }, effectKey: `entrada:${seq}`,
      reason: 'Compra SINTETICO', ...extra,
    };
  };
  const sale = (productId: string, qtyMilli: number, extra: Partial<StockMovementRequest> = {}): StockMovementRequest => {
    seq += 1;
    return { kind: 'sale_output', productId, locationId: MAIN, lotId: null, qtyMilli, origin: { kind: 'venda', id: `v-${seq}` }, effectKey: `venda:${seq}`, reason: 'Venda SINTETICO', ...extra };
  };
  const open = (input: Partial<Parameters<typeof service.open>[1]> = {}, actor = COUNTER, key = KEY(`abre-${++seq}`), access: CountAccess = TODA_A_EMPRESA) =>
    service.open(ctx(actor), { locationId: MAIN, blind: true, ...input }, key, access);
  const lineOf = (count: InventoryCount, productId: string, lotId: string | null = null) => count.lines.find((line) => line.productId === productId && line.lotId === lotId)!;
  return { backend, memory, service, events, ctx, post, entry, sale, open, lineOf };
}

/** Contagem aberta, contada (por `COUNTER`) e encerrada para revisão. */
async function countAndClose(f: ReturnType<typeof fixture>, items: Array<{ productId: string; lotId?: string | null; qtyMilli: number }>, input: Partial<Parameters<InventoryCountService<unknown>['open']>[1]> = {}) {
  const { count } = await f.open(input);
  await f.service.recordCount(f.ctx(COUNTER), count.id, items.map((item) => ({ productId: item.productId, lotId: item.lotId ?? null, qtyMilli: item.qtyMilli })), TODA_A_EMPRESA);
  await f.service.close(f.ctx(COUNTER), count.id, TODA_A_EMPRESA);
  return count.id;
}

describe('F5-B5: inventário — abrir e contar (contagem cega)', () => {
  it('estados do plano; códigos de erro com mensagens em português e próxima ação', async () => {
    expect(COUNT_STATUSES).toEqual(['aberta', 'contando', 'em_revisao', 'aprovada', 'cancelada']);
    const f = fixture();
    const failures = await Promise.all([
      errorOf(f.service.get(scope, MISSING, TODA_A_EMPRESA)),
      errorOf(f.open({ locationId: MISSING })),
      errorOf(f.service.close(f.ctx(COUNTER), MISSING, TODA_A_EMPRESA)),
    ]);
    for (const failure of failures) {
      expect(failure?.message.length).toBeGreaterThan(20);
      expect(failure?.message).not.toMatch(/\b(the|is|was|not|already|required|invalid)\b/iu);
    }
    for (const code of INVENTORY_COUNT_ERROR_CODES) expect(code).toMatch(/^INVENTORY_COUNT_/u);
  });

  it('abrir grava o snapshot do depósito × lote no momento da abertura; produtos fora do recorte não entram', async () => {
    const f = fixture();
    await f.post([f.entry(P, 10_000, 10_000), f.entry(Q, 4_000, 800), f.entry(LOTTED, 3_000, 900, { newLot: undefined, lotId: LOT_A }), f.entry(P, 1_000, 100, { locationId: BACK })]);
    const { count, replayed } = await f.open();
    expect(replayed).toBe(false);
    expect(count).toMatchObject({ status: 'aberta', version: 1, blind: true, locationId: MAIN, productIds: null });
    expect(count.lines.map((line) => [line.productId, line.lotId, line.snapshotQtyMilli, line.counted])).toEqual([
      [P, null, 10_000, false], [Q, null, 4_000, false], [LOTTED, LOT_A, 3_000, false],
    ].sort((left, right) => String(left[0]).localeCompare(String(right[0])) || String(left[1] ?? '').localeCompare(String(right[1] ?? ''))));
    // Recorte por produtos: só eles; produto sem linha de saldo e sem lote entra com snapshot 0.
    const { count: partial } = await f.open({ locationId: BACK, productIds: [P, Q] });
    expect(partial.productIds).toEqual([P, Q].sort());
    expect(partial.lines.map((line) => [line.productId, line.snapshotQtyMilli])).toEqual([[P, 1_000], [Q, 0]]);
  });

  it('contagem cega não devolve o saldo do sistema: a visão de quem conta não traz snapshot, esperado nem custo; sem cegueira mostra o snapshot', async () => {
    const f = fixture();
    await f.post([f.entry(P, 10_000, 10_000), f.entry(P, 1_000, 100, { locationId: BACK })]);
    const { count } = await f.open({ blind: true });
    const recorded = await f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: P, lotId: null, qtyMilli: 9_000 }], TODA_A_EMPRESA);
    const counterView = countView(recorded.count);
    const text = JSON.stringify(counterView);
    expect(text).not.toMatch(/snapshot|expected|esperado|Cents|cost/iu);
    expect(counterView.lines[0]).toMatchObject({ productId: P, counted: true, countedQtyMilli: 9_000, countedBy: COUNTER });
    const visible = countView((await f.open({ locationId: BACK, blind: false })).count);
    expect(JSON.stringify(visible)).toContain('snapshotQtyMilli');
    expect(JSON.stringify(visible)).not.toMatch(/Cents|cost/iu);
  });

  it('abrir é idempotente pela chave (mesmo corpo → a mesma; outro corpo → 409); um inventário ativo por depósito (409)', async () => {
    const f = fixture();
    const key = KEY('idem');
    const first = await f.open({}, COUNTER, key);
    const again = await f.open({ reason: 'outro texto de motivo' }, COUNTER, key);
    expect(again).toMatchObject({ replayed: true, count: { id: first.count.id } });
    expect(await errorOf(f.open({ blind: false }, COUNTER, key))).toMatchObject({ code: 'INVENTORY_COUNT_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(await errorOf(f.open({}, COUNTER, KEY('segundo')))).toMatchObject({ code: 'INVENTORY_COUNT_LOCATION_BUSY', statusCode: 409 });
    // Cancelado, o depósito libera.
    await f.service.cancel(f.ctx(APPROVER), first.count.id, 'Abrimos por engano', TODA_A_EMPRESA);
    expect((await f.open({}, COUNTER, KEY('terceiro'))).count.status).toBe('aberta');
  });

  it('depósito/unidade fora do alcance → a mesma resposta do inexistente (abrir, ler, contar, revisar, aprovar)', async () => {
    const f = fixture();
    const hiddenAccess: CountAccess = { visible: (locationId) => locationId !== HIDDEN };
    const missingOpen = await errorOf(f.open({ locationId: MISSING }, COUNTER, KEY('x1'), hiddenAccess));
    const hiddenOpen = await errorOf(f.open({ locationId: HIDDEN }, COUNTER, KEY('x2'), hiddenAccess));
    const foreignOpen = await errorOf(f.open({ locationId: FOREIGN }, COUNTER, KEY('x3'), hiddenAccess));
    expect(hiddenOpen).toEqual(missingOpen);
    expect(foreignOpen).toEqual(missingOpen);
    expect(missingOpen).toMatchObject({ code: 'INVENTORY_LOCATION_NOT_FOUND', statusCode: 404 });
    const { count } = await f.open({ locationId: HIDDEN }, APPROVER, KEY('x4'));
    const notFound = await errorOf(f.service.get(scope, MISSING, hiddenAccess));
    expect(notFound).toMatchObject({ code: 'INVENTORY_COUNT_NOT_FOUND', statusCode: 404 });
    for (const work of [
      f.service.get(scope, count.id, hiddenAccess),
      f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: P, lotId: null, qtyMilli: 1 }], hiddenAccess),
      f.service.close(f.ctx(COUNTER), count.id, hiddenAccess),
      f.service.review(scope, count.id, hiddenAccess),
      f.service.approve(f.ctx(APPROVER), count.id, { previewHash: 'a'.repeat(64), idempotencyKey: KEY('x5'), approverCount: 1 }, hiddenAccess),
      f.service.get(OTHER, count.id, TODA_A_EMPRESA),
    ]) {
      expect(await errorOf(work)).toEqual(notFound);
    }
  });

  it('duas pessoas contando o mesmo item: a segunda recebe 409 (sem ver o número); a mesma pessoa repetindo o mesmo número → repetição; recontagem explícita grava nova linha', async () => {
    const f = fixture();
    await f.post([f.entry(P, 10_000, 10_000)]);
    const { count } = await f.open();
    const first = await f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: P, lotId: null, qtyMilli: 9_000 }], TODA_A_EMPRESA);
    expect(first).toMatchObject({ replayed: false, count: { status: 'contando', version: 2 } });
    const line = f.lineOf(first.count, P);
    // A mesma pessoa, o mesmo número (clique duplo): repetição, nada muda.
    expect(await f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: P, lotId: null, qtyMilli: 9_000 }], TODA_A_EMPRESA)).toMatchObject({ replayed: true, count: { version: 2 } });
    // Outra pessoa (ou outro número) sem recontagem explícita: 409 — nada de "a última escrita vence".
    const other = await errorOf(f.service.recordCount(f.ctx(COUNTER_2), count.id, [{ productId: P, lotId: null, qtyMilli: 8_000 }], TODA_A_EMPRESA));
    expect(other).toMatchObject({ code: 'INVENTORY_COUNT_LINE_ALREADY_COUNTED', statusCode: 409 });
    // Quem contou e quando, nunca o número contado (a contagem continua cega para a segunda pessoa).
    expect(other?.details).toEqual({ lineId: line.lineId, countedBy: COUNTER, countedAt: expect.any(String) });
    expect(await errorOf(f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: P, lotId: null, qtyMilli: 8_500 }], TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_COUNT_LINE_ALREADY_COUNTED' });
    // Recontagem explícita: linha nova apontando a anterior; a anterior fica na trilha.
    const recount = await f.service.recordCount(f.ctx(COUNTER_2), count.id, [{ productId: P, lotId: null, qtyMilli: 8_000, recountOf: line.lineId }], TODA_A_EMPRESA);
    const current = f.lineOf(recount.count, P);
    expect(current).toMatchObject({ countedQtyMilli: 8_000, countedBy: COUNTER_2, recountOf: line.lineId, recounts: 1, baseLineId: line.lineId });
    expect(current.lineId).not.toBe(line.lineId);
    // Recontagem que aponta uma linha que já foi recontada (outra pessoa chegou antes): 409.
    expect(await errorOf(f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: P, lotId: null, qtyMilli: 7_000, recountOf: line.lineId }], TODA_A_EMPRESA)))
      .toMatchObject({ code: 'INVENTORY_COUNT_RECOUNT_STALE', statusCode: 409 });
    // Repetir a mesma recontagem (mesma pessoa, mesmo número) é repetição.
    expect(await f.service.recordCount(f.ctx(COUNTER_2), count.id, [{ productId: P, lotId: null, qtyMilli: 8_000, recountOf: line.lineId }], TODA_A_EMPRESA)).toMatchObject({ replayed: true });
    // O mesmo item duas vezes no mesmo envio → 422.
    expect(await errorOf(f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: Q, lotId: null, qtyMilli: 1 }, { productId: Q, lotId: null, qtyMilli: 2 }], TODA_A_EMPRESA)))
      .toMatchObject({ code: 'INVENTORY_COUNT_INVALID', statusCode: 422 });
  });

  it('lote e validade quando o produto exige: lote obrigatório; lote novo com validade; produto sem lote recusa lote; código já existente → use o lote existente', async () => {
    const f = fixture();
    await f.post([f.entry(LOTTED, 2_000, 1_000, { lotId: LOT_A })]);
    const { count } = await f.open();
    const rec = (items: Parameters<typeof f.service.recordCount>[2]) => errorOf(f.service.recordCount(f.ctx(COUNTER), count.id, items, TODA_A_EMPRESA));
    expect(await rec([{ productId: LOTTED, lotId: null, qtyMilli: 1_000 }])).toMatchObject({ code: 'INVENTORY_LOT_REQUIRED', statusCode: 422 });
    expect(await rec([{ productId: LOTTED, lotId: null, newLot: { code: 'L-NOVO' }, qtyMilli: 1_000 }])).toMatchObject({ code: 'INVENTORY_LOT_EXPIRY_REQUIRED', statusCode: 422 });
    expect(await rec([{ productId: LOTTED, lotId: null, newLot: { code: 'l-a', expiresOn: '2027-01-31' }, qtyMilli: 1_000 }])).toMatchObject({ code: 'INVENTORY_COUNT_LOT_EXISTS', statusCode: 409 });
    expect(await rec([{ productId: P, lotId: LOT_A, qtyMilli: 1_000 }])).toMatchObject({ code: 'INVENTORY_LOT_NOT_TRACKED', statusCode: 422 });
    expect(await rec([{ productId: LOTTED, lotId: '30000000-0000-4000-8000-00000000ffff', qtyMilli: 1_000 }])).toMatchObject({ code: 'INVENTORY_LOT_NOT_FOUND', statusCode: 422 });
    // Lote existente que não tinha saldo no depósito ao abrir (L-B) entra com snapshot 0; lote novo com validade também.
    const recorded = await f.service.recordCount(f.ctx(COUNTER), count.id, [
      { productId: LOTTED, lotId: LOT_A, qtyMilli: 2_000 },
      { productId: LOTTED, lotId: LOT_B, qtyMilli: 500 },
      { productId: LOTTED, lotId: null, newLot: { code: 'l-novo', expiresOn: '2027-06-30' }, qtyMilli: 1_000 },
    ], TODA_A_EMPRESA);
    expect(recorded.count.lines.filter((line) => line.productId === LOTTED).map((line) => [line.lotId, line.newLot?.code ?? null, line.snapshotQtyMilli, line.countedQtyMilli]))
      .toEqual([[LOT_A, null, 2_000, 2_000], [LOT_B, null, 0, 500], [null, 'L-NOVO', 0, 1_000]]);
    await f.service.close(f.ctx(COUNTER), count.id, TODA_A_EMPRESA);
    const review = await f.service.review(scope, count.id, TODA_A_EMPRESA);
    const approved = await f.service.approve(f.ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('lote'), approverCount: 2 }, TODA_A_EMPRESA);
    // A sobra do lote novo cria o lote pelo próprio razão (T2) e entra pelo custo médio (2,000 / 1000 → 1,000 = 500).
    expect(approved.movements.map((movement) => [movement.direction, movement.qtyMilli, movement.valueCents])).toEqual([['in', 500, 250], ['in', 1_000, 500]]);
    const created = f.memory.lotRows(scope).find((lot) => lot.code === 'L-NOVO');
    expect(created).toMatchObject({ productId: LOTTED, expiresOn: '2027-06-30' });
    expect(approved.movements[1]!.lotId).toBe(created!.id);
    // Produto com lote sem validade obrigatória: lote novo sem validade passa.
    const { count: plain } = await f.open({ locationId: BACK, productIds: [PLAIN_LOT] });
    expect((await f.service.recordCount(f.ctx(COUNTER), plain.id, [{ productId: PLAIN_LOT, lotId: null, newLot: { code: 'P1' }, qtyMilli: 3 }], TODA_A_EMPRESA)).count.lines[0]).toMatchObject({ snapshotQtyMilli: 0 });
  });

  it('produto fora do recorte do inventário → 422; produto sem estoque próprio (serviço) → 409; quantidade fracionária → 422', async () => {
    const f = fixture();
    f.memory.seedProduct(scope, { productId: '10000000-0000-4000-8000-0000000000b9', name: 'Instalação', type: 'servico' });
    const { count } = await f.open({ productIds: [P] });
    expect(await errorOf(f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: Q, lotId: null, qtyMilli: 1 }], TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_COUNT_ITEM_OUT_OF_SCOPE', statusCode: 422 });
    const { count: all } = await f.open({ locationId: BACK });
    expect(await errorOf(f.service.recordCount(f.ctx(COUNTER), all.id, [{ productId: '10000000-0000-4000-8000-0000000000b9', lotId: null, qtyMilli: 1 }], TODA_A_EMPRESA)))
      .toMatchObject({ code: 'INVENTORY_PRODUCT_NOT_STOCKABLE' });
    expect(await errorOf(f.service.recordCount(f.ctx(COUNTER), all.id, [{ productId: Q, lotId: null, qtyMilli: 1.5 }], TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_COUNT_INVALID', statusCode: 422 });
    // Inventário do depósito inteiro aceita produto achado que não tinha saldo (snapshot 0).
    expect(f.lineOf((await f.service.recordCount(f.ctx(COUNTER), all.id, [{ productId: Q, lotId: null, qtyMilli: 2_000 }], TODA_A_EMPRESA)).count, Q)).toMatchObject({ snapshotQtyMilli: 0, countedQtyMilli: 2_000 });
  });
});

describe('F5-B5: inventário — revisar (prévia) e aprovar', () => {
  it('aprovação gera ajuste só pela diferença real (linhas sem diferença e não contadas não geram movimento)', async () => {
    const f = fixture();
    await f.post([f.entry(P, 10_000, 10_000), f.entry(Q, 5_000, 1_000)]);
    f.memory.seedProduct(scope, { productId: '10000000-0000-4000-8000-0000000000ba', name: 'Borracha' });
    await f.post([f.entry('10000000-0000-4000-8000-0000000000ba', 1_000, 100)]);
    const id = await countAndClose(f, [{ productId: P, qtyMilli: 10_000 }, { productId: Q, qtyMilli: 4_000 }]);
    const review = await f.service.review(scope, id, TODA_A_EMPRESA);
    expect(review.lines.map((line) => [line.productId, line.counted, line.expectedQtyMilli, line.countedQtyMilli, line.differenceMilli, line.direction])).toEqual([
      [P, true, 10_000, 10_000, 0, null], [Q, true, 5_000, 4_000, -1_000, 'out'], ['10000000-0000-4000-8000-0000000000ba', false, 1_000, null, null, null],
    ]);
    expect(review.uncountedLines).toBe(1);
    const approved = await f.service.approve(f.ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('real'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(approved.movements).toHaveLength(1);
    expect(approved.movements[0]).toMatchObject({ kind: 'count_adjustment', direction: 'out', productId: Q, qtyMilli: 1_000, valueCents: 200 });
    expect(approved.count).toMatchObject({ status: 'aprovada', approvedBy: APPROVER, approvedShortageCents: 200, approvedSurplusCents: 0, selfApproved: false });
    expect(f.memory.companyRow(scope, Q)).toMatchObject({ qtyMilli: 4_000, valueCents: 800 });
    expect(f.memory.companyRow(scope, P)).toMatchObject({ qtyMilli: 10_000, valueCents: 10_000 });
  });

  it('venda durante a contagem não vira falta (snapshot 10,000 às 08:00; contado 10,000 às 08:10; venda de 2,000 às 09:00; aprovação às 10:00 com saldo 8,000 → ajuste 0)', async () => {
    const f = fixture();
    await f.post([f.entry(P, 10_000, 10_000)]);
    const { count } = await f.open();                                                                  // 08:00 — snapshot 10,000
    await f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: P, lotId: null, qtyMilli: 10_000 }], TODA_A_EMPRESA); // 08:10 — contado 10,000
    await f.post([f.sale(P, 2_000)]);                                                                  // 09:00 — venda de 2,000
    await f.service.close(f.ctx(COUNTER), count.id, TODA_A_EMPRESA);
    expect(f.memory.companyRow(scope, P)).toMatchObject({ qtyMilli: 8_000 });
    const review = await f.service.review(scope, count.id, TODA_A_EMPRESA);                                           // 10:00
    expect(review.lines[0]).toMatchObject({ snapshotQtyMilli: 10_000, movementsDuringCountMilli: 0, expectedQtyMilli: 10_000, differenceMilli: 0, direction: null });
    const approved = await f.service.approve(f.ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('venda'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(approved.movements).toEqual([]);
    expect(f.memory.companyRow(scope, P)).toMatchObject({ qtyMilli: 8_000, valueCents: 8_000 });
    // E a venda ANTES de contar o item (08:05): contado 8,000 = esperado 10,000 − 2,000 → ajuste 0.
    const g = fixture();
    await g.post([g.entry(P, 10_000, 10_000)]);
    const { count: second } = await g.open();
    await g.post([g.sale(P, 2_000)]);
    await g.service.recordCount(g.ctx(COUNTER), second.id, [{ productId: P, lotId: null, qtyMilli: 8_000 }], TODA_A_EMPRESA);
    await g.service.close(g.ctx(COUNTER), second.id, TODA_A_EMPRESA);
    expect((await g.service.review(scope, second.id, TODA_A_EMPRESA)).lines[0]).toMatchObject({ snapshotQtyMilli: 10_000, movementsDuringCountMilli: -2_000, expectedQtyMilli: 8_000, differenceMilli: 0 });
  });

  it('ajuste de falta sai pelo custo médio (caso 12: posição 20,000 / R$ 220,00, contado 18,000 → falta 2,000 por R$ 22,00)', async () => {
    const f = fixture();
    await f.post([f.entry(P, 10_000, 10_000), f.entry(P, 10_000, 12_000)]);
    const id = await countAndClose(f, [{ productId: P, qtyMilli: 18_000 }]);
    const review = await f.service.review(scope, id, TODA_A_EMPRESA);
    expect(review.lines[0]).toMatchObject({ differenceMilli: -2_000, direction: 'out', estimatedValueCents: 2_200 });
    expect(review).toMatchObject({ estimatedShortageCents: 2_200, estimatedSurplusCents: 0 });
    const approved = await f.service.approve(f.ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('falta'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(approved.movements[0]).toMatchObject({ kind: 'count_adjustment', direction: 'out', qtyMilli: 2_000, valueCents: 2_200 });
    expect(approved).toMatchObject({ shortageCents: 2_200, surplusCents: 0 });
    expect(f.memory.companyRow(scope, P)).toMatchObject({ qtyMilli: 18_000, valueCents: 19_800 });
  });

  it('ajuste de sobra entra pelo custo médio atual com motivo (20,000 / 22000 e contado 23,000 → +3,000 por 3300)', async () => {
    const f = fixture();
    await f.post([f.entry(P, 10_000, 10_000), f.entry(P, 10_000, 12_000)]);
    const id = await countAndClose(f, [{ productId: P, qtyMilli: 23_000 }], { reason: 'Inventário anual SINTETICO' });
    const review = await f.service.review(scope, id, TODA_A_EMPRESA);
    expect(review.lines[0]).toMatchObject({ differenceMilli: 3_000, direction: 'in', estimatedValueCents: 3_300 });
    const approved = await f.service.approve(f.ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('sobra'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(approved.movements[0]).toMatchObject({ direction: 'in', qtyMilli: 3_000, valueCents: 3_300 });
    const movement = f.memory.movements(scope).at(-1)!;
    expect(movement).toMatchObject({ kind: 'count_adjustment', qtyMilli: 3_000, valueCents: 3_300, originKind: 'contagem', originId: id });
    expect(movement.reason).toContain('Inventário anual SINTETICO');
    expect(movement.effectKey).toBe(`contagem:${id}:${review.lines[0]!.lineId}`);
  });

  it('sobra com saldo zero entra pelo último custo médio (última posição 2,000 / 667; sobra 1,000 → 333,5 → 334)', async () => {
    const f = fixture();
    await f.post([f.entry(P, 3_000, 1_000), f.sale(P, 1_000), f.sale(P, 2_000)]);
    expect(f.memory.companyRow(scope, P)).toMatchObject({ qtyMilli: 0, valueCents: 0 });
    const id = await countAndClose(f, [{ productId: P, qtyMilli: 1_000 }]);
    const review = await f.service.review(scope, id, TODA_A_EMPRESA);
    expect(review.lines[0]).toMatchObject({ expectedQtyMilli: 0, differenceMilli: 1_000, direction: 'in', estimatedValueCents: 334 });
    const approved = await f.service.approve(f.ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('zero'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(approved.movements[0]).toMatchObject({ qtyMilli: 1_000, valueCents: 334 });
    // Produto que nunca teve posição: sobra entra por 0 e marca custo desconhecido.
    const id2 = await countAndClose(f, [{ productId: Q, qtyMilli: 2_000 }], { locationId: BACK });
    const review2 = await f.service.review(scope, id2, TODA_A_EMPRESA);
    expect(review2.lines[0]).toMatchObject({ estimatedValueCents: 0, costUnknown: true });
    expect((await f.service.approve(f.ctx(APPROVER), id2, { previewHash: review2.previewHash, idempotencyKey: KEY('nunca'), approverCount: 2 }, TODA_A_EMPRESA)).movements[0]).toMatchObject({ valueCents: 0 });
    expect(f.memory.companyRow(scope, Q)).toMatchObject({ qtyMilli: 2_000, valueCents: 0, costUnknown: true });
  });

  it('preview velho → 409 INVENTORY_PREVIEW_STALE (a contagem mudou: recontagem depois da revisão); a nova prévia aprova', async () => {
    const f = fixture();
    await f.post([f.entry(P, 10_000, 10_000)]);
    const id = await countAndClose(f, [{ productId: P, qtyMilli: 9_000 }]);
    const old = await f.service.review(scope, id, TODA_A_EMPRESA);
    await f.service.recordCount(f.ctx(COUNTER_2), id, [{ productId: P, lotId: null, qtyMilli: 9_500, recountOf: old.lines[0]!.lineId }], TODA_A_EMPRESA);
    const stale = await errorOf(f.service.approve(f.ctx(APPROVER), id, { previewHash: old.previewHash, idempotencyKey: KEY('velha'), approverCount: 2 }, TODA_A_EMPRESA));
    expect(stale).toMatchObject({ code: 'INVENTORY_PREVIEW_STALE', statusCode: 409 });
    expect(f.memory.movements(scope).filter((movement) => movement.kind === 'count_adjustment')).toEqual([]);
    const fresh = await f.service.review(scope, id, TODA_A_EMPRESA);
    expect(fresh.previewHash).not.toBe(old.previewHash);
    expect((await f.service.approve(f.ctx(APPROVER), id, { previewHash: fresh.previewHash, idempotencyKey: KEY('nova'), approverCount: 2 }, TODA_A_EMPRESA)).movements[0]).toMatchObject({ qtyMilli: 500 });
  });

  it('venda entre a revisão e a aprovação não invalida a prévia e o valor real é devolvido (estimado ≠ real)', async () => {
    const f = fixture();
    await f.post([f.entry(P, 3_000, 1_000)]);
    const id = await countAndClose(f, [{ productId: P, qtyMilli: 2_000 }]);
    const review = await f.service.review(scope, id, TODA_A_EMPRESA);
    expect(review.lines[0]).toMatchObject({ differenceMilli: -1_000, estimatedValueCents: 333 });
    expect(countPreviewHash).toBeTypeOf('function');
    // Venda de 1,000 depois da revisão: posição 2,000 / 667; a falta de 1,000 sai pela posição de AGORA (0,5 × 667 = 333,5 → 334).
    await f.post([f.sale(P, 1_000)]);
    expect((await f.service.review(scope, id, TODA_A_EMPRESA)).previewHash).toBe(review.previewHash);
    const approved = await f.service.approve(f.ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('entre'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(approved.movements[0]).toMatchObject({ qtyMilli: 1_000, valueCents: 334 });
    // O estimado da prévia (333) não é o gravado: a resposta da aprovação traz o REAL (334) por linha.
    expect(approved.lines[0]).toMatchObject({ differenceMilli: -1_000, valueCents: 334 });
    expect(approved.lines[0]!.valueCents).not.toBe(review.lines[0]!.estimatedValueCents);
    expect(f.memory.companyRow(scope, P)).toMatchObject({ qtyMilli: 1_000, valueCents: 333 });
  });

  it('aprovar duas vezes não ajusta duas vezes: mesma chave → a mesma resposta (replayed, mesmos movimentos e valores); outra chave → 409; mesma chave com outro previewHash → 409', async () => {
    const f = fixture();
    await f.post([f.entry(P, 10_000, 10_000)]);
    const id = await countAndClose(f, [{ productId: P, qtyMilli: 7_000 }]);
    const review = await f.service.review(scope, id, TODA_A_EMPRESA);
    const key = KEY('duas');
    const first = await f.service.approve(f.ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: key, approverCount: 2 }, TODA_A_EMPRESA);
    const again = await f.service.approve(f.ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: key, approverCount: 2 }, TODA_A_EMPRESA);
    expect(again.replayed).toBe(true);
    expect(again.movements).toEqual(first.movements.map((movement) => ({ ...movement })));
    expect(again).toMatchObject({ shortageCents: first.shortageCents, surplusCents: 0, count: { status: 'aprovada', version: first.count.version } });
    expect(await errorOf(f.service.approve(f.ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('outra'), approverCount: 2 }, TODA_A_EMPRESA)))
      .toMatchObject({ code: 'INVENTORY_COUNT_STATE', statusCode: 409 });
    expect(await errorOf(f.service.approve(f.ctx(APPROVER), id, { previewHash: 'b'.repeat(64), idempotencyKey: key, approverCount: 2 }, TODA_A_EMPRESA)))
      .toMatchObject({ code: 'INVENTORY_COUNT_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(f.memory.movements(scope).filter((movement) => movement.kind === 'count_adjustment')).toHaveLength(1);
    expect(f.memory.companyRow(scope, P)).toMatchObject({ qtyMilli: 7_000, valueCents: 7_000 });
  });

  it('estados: revisar e aprovar só "em revisão"; encerrar sem nada contado → 409; cancelado/aprovado não recebe contagem', async () => {
    const f = fixture();
    await f.post([f.entry(P, 1_000, 100)]);
    const { count } = await f.open();
    expect(await errorOf(f.service.close(f.ctx(COUNTER), count.id, TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_COUNT_EMPTY', statusCode: 409 });
    expect(await errorOf(f.service.review(scope, count.id, TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_COUNT_STATE', statusCode: 409 });
    await f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: P, lotId: null, qtyMilli: 1_000 }], TODA_A_EMPRESA);
    expect(await errorOf(f.service.review(scope, count.id, TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_COUNT_STATE' });
    expect(await errorOf(f.service.approve(f.ctx(APPROVER), count.id, { previewHash: 'c'.repeat(64), idempotencyKey: KEY('cedo'), approverCount: 2 }, TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_COUNT_STATE' });
    const closed = await f.service.close(f.ctx(COUNTER), count.id, TODA_A_EMPRESA);
    expect(closed).toMatchObject({ replayed: false, count: { status: 'em_revisao', closedBy: COUNTER } });
    expect(await f.service.close(f.ctx(COUNTER), count.id, TODA_A_EMPRESA)).toMatchObject({ replayed: true });
    const review = await f.service.review(scope, count.id, TODA_A_EMPRESA);
    await f.service.approve(f.ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('fim'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(await errorOf(f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: P, lotId: null, qtyMilli: 1 }], TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_COUNT_STATE' });
    expect(await errorOf(f.service.cancel(f.ctx(APPROVER), count.id, 'tarde demais', TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_COUNT_STATE' });
  });

  it('aprovador ≠ quem contou quando a empresa tem mais de um usuário com inventory.approve (403); com um só, aprova e fica registrado', async () => {
    const f = fixture();
    await f.post([f.entry(P, 5_000, 500)]);
    const { count } = await f.open({}, APPROVER);
    await f.service.recordCount(f.ctx(APPROVER), count.id, [{ productId: P, lotId: null, qtyMilli: 4_000 }], TODA_A_EMPRESA);
    await f.service.close(f.ctx(APPROVER), count.id, TODA_A_EMPRESA);
    const review = await f.service.review(scope, count.id, TODA_A_EMPRESA);
    expect(await errorOf(f.service.approve(f.ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('auto'), approverCount: 2 }, TODA_A_EMPRESA)))
      .toMatchObject({ code: 'INVENTORY_COUNT_SELF_APPROVAL_FORBIDDEN', statusCode: 403 });
    expect(f.memory.movements(scope).filter((movement) => movement.kind === 'count_adjustment')).toEqual([]);
    const approved = await f.service.approve(f.ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('unico'), approverCount: 1 }, TODA_A_EMPRESA);
    expect(approved.count).toMatchObject({ status: 'aprovada', selfApproved: true });
    const trail = f.events.find((event) => event.action === 'inventory.count.approve')!;
    expect(trail.after).toMatchObject({ selfApproved: true, approverCount: 1, countedBy: [APPROVER] });
  });

  it('FIX-F5-O4 M1: a cadeia de recontagem inteira conta — A conta, B reconta e A aprova com 2 aprovadores → 403; com 1 só, aprova e registra os dois', async () => {
    const f = fixture();
    await f.post([f.entry(P, 5_000, 500)]);
    const { count } = await f.open({}, APPROVER);
    const first = await f.service.recordCount(f.ctx(APPROVER), count.id, [{ productId: P, lotId: null, qtyMilli: 4_000 }], TODA_A_EMPRESA);
    await f.service.recordCount(f.ctx(COUNTER_2), count.id, [{ productId: P, lotId: null, qtyMilli: 4_500, recountOf: f.lineOf(first.count, P).lineId }], TODA_A_EMPRESA);
    await f.service.close(f.ctx(COUNTER_2), count.id, TODA_A_EMPRESA);
    const review = await f.service.review(scope, count.id, TODA_A_EMPRESA);
    // A linha vigente é a do COUNTER_2, mas o APPROVER contou o mesmo item antes: é autoaprovação.
    expect(review.lines[0]).toMatchObject({ countedBy: COUNTER_2, countedQtyMilli: 4_500 });
    expect(await errorOf(f.service.approve(f.ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('cadeia'), approverCount: 2 }, TODA_A_EMPRESA)))
      .toMatchObject({ code: 'INVENTORY_COUNT_SELF_APPROVAL_FORBIDDEN', statusCode: 403, details: { approverCount: 2 } });
    expect(f.memory.movements(scope).filter((movement) => movement.kind === 'count_adjustment')).toEqual([]);
    const approved = await f.service.approve(f.ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('cadeia-1'), approverCount: 1 }, TODA_A_EMPRESA);
    expect(approved.count).toMatchObject({ status: 'aprovada', selfApproved: true });
    const trail = f.events.find((event) => event.action === 'inventory.count.approve')!;
    expect(trail.after).toMatchObject({ selfApproved: true, approverCount: 1, countedBy: [COUNTER_2, APPROVER].sort() });
  });

  it('FIX-F5-O4 M1: quem conta como aprovador do depósito — o dono sempre; os outros só se alcançam a unidade do depósito (depósito sem unidade: todos)', async () => {
    const UNIT_U = '44444444-4444-4444-8444-444444444444';
    const UNIT_V = '55555555-5555-4555-8555-555555555555';
    const candidates = [
      { userId: 'dono', companyRole: null, tenantRole: 'tenant_owner', businessUnitIds: [] },
      { userId: 'gerente-u', companyRole: 'manager', tenantRole: null, businessUnitIds: [UNIT_U] },
      { userId: 'gerente-sem-unidade', companyRole: 'manager', tenantRole: null, businessUnitIds: [] },
      { userId: 'atende-u', companyRole: 'operator', tenantRole: null, businessUnitIds: [UNIT_U] },
    ];
    const decide = async (candidate: { userId: string }) => ({ allowed: candidate.userId !== 'atende-u', isOwner: candidate.userId === 'dono' });
    expect(await countInventoryApprovers(candidates, decide, null)).toBe(3);
    expect(await countInventoryApprovers(candidates, decide, UNIT_U)).toBe(2);
    expect(await countInventoryApprovers(candidates, decide, UNIT_V)).toBe(1);
  });

  it('trilha: quem abriu, quem contou cada linha (e recontou), quem encerrou e quem aprovou, e o que mudou (movimentos)', async () => {
    const f = fixture();
    await f.post([f.entry(P, 10_000, 10_000)]);
    const { count } = await f.open({ reason: 'Inventário SINTETICO' });
    const first = await f.service.recordCount(f.ctx(COUNTER), count.id, [{ productId: P, lotId: null, qtyMilli: 9_000 }], TODA_A_EMPRESA);
    await f.service.recordCount(f.ctx(COUNTER_2), count.id, [{ productId: P, lotId: null, qtyMilli: 9_500, recountOf: f.lineOf(first.count, P).lineId }], TODA_A_EMPRESA);
    await f.service.close(f.ctx(COUNTER_2), count.id, TODA_A_EMPRESA);
    const review = await f.service.review(scope, count.id, TODA_A_EMPRESA);
    const approved = await f.service.approve(f.ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('trilha'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(f.events.map((event) => [event.action, event.resource, event.recordId])).toEqual([
      ['inventory.count.open', 'inventory_counts', count.id],
      ['inventory.count.record', 'inventory_counts', count.id],
      ['inventory.count.record', 'inventory_counts', count.id],
      ['inventory.count.close', 'inventory_counts', count.id],
      ['inventory.count.approve', 'inventory_counts', count.id],
    ]);
    expect(f.events[1]!.after).toMatchObject({ lines: [{ productId: P, countedQtyMilli: 9_000, countedBy: COUNTER, recountOf: null }] });
    expect(f.events[2]!.after).toMatchObject({ lines: [{ productId: P, countedQtyMilli: 9_500, countedBy: COUNTER_2, recountOf: f.lineOf(first.count, P).lineId }] });
    expect(f.events[4]!.after).toMatchObject({
      status: 'aprovada', approvedBy: APPROVER, countedBy: [COUNTER, COUNTER_2], movements: approved.movements.map((movement) => movement.id),
      lines: [{ productId: P, expectedQtyMilli: 10_000, countedQtyMilli: 9_500, differenceMilli: -500, valueCents: 500 }],
    });
    // Nenhum resumo da trilha leva número de custo (o corte de custo da trilha olha as chaves *Cents).
    for (const event of f.events) expect(event.summary).not.toMatch(/\d{3,}/u);
  });

  it('conferencia-estoque acha zero divergência depois do ajuste (falta, sobra, lote novo)', async () => {
    const f = fixture();
    await f.post([f.entry(P, 10_000, 10_000), f.entry(Q, 2_000, 300), f.entry(LOTTED, 1_000, 500, { lotId: LOT_A })]);
    const id = await countAndClose(f, [{ productId: P, qtyMilli: 9_000 }, { productId: Q, qtyMilli: 3_500 }, { productId: LOTTED, lotId: LOT_A, qtyMilli: 0 }]);
    await f.service.recordCount(f.ctx(COUNTER), id, [{ productId: LOTTED, lotId: null, newLot: { code: 'ACHADO', expiresOn: '2027-02-01' }, qtyMilli: 2_000 }], TODA_A_EMPRESA);
    const review = await f.service.review(scope, id, TODA_A_EMPRESA);
    await f.service.approve(f.ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('confere'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(findDivergences(await new InMemoryInventoryReconciliationSource(f.memory).snapshot(scope))).toEqual([]);
  });

  it('leitura determinística: linhas na mesma ordem (produto, sem lote, lotes existentes, lotes novos por código, id) e lista com created_at DESC, id DESC', async () => {
    const f = fixture();
    await f.post([f.entry(Q, 1_000, 100), f.entry(P, 1_000, 100), f.entry(LOTTED, 1_000, 100, { lotId: LOT_B }), f.entry(LOTTED, 1_000, 100, { lotId: LOT_A })]);
    const { count } = await f.open();
    const again = await f.service.get(scope, count.id, TODA_A_EMPRESA);
    expect(again.lines.map((line) => line.lineId)).toEqual(count.lines.map((line) => line.lineId));
    expect(count.lines.map((line) => [line.productId, line.lotId])).toEqual([[P, null], [Q, null], [LOTTED, LOT_A], [LOTTED, LOT_B]]);
    const { count: second } = await f.open({ locationId: BACK });
    const listed = await f.service.list(scope, { locationIds: [MAIN, BACK], limit: 10, offset: 0 });
    expect(listed.items.map((item) => item.id)).toEqual([second.id, count.id]);
    expect(listed.total).toBe(2);
    // Lista vazia de depósitos = nada (nunca "sem filtro").
    expect(await f.service.list(scope, { locationIds: [], limit: 10, offset: 0 })).toEqual({ items: [], total: 0 });
  });

  it('a estimativa da sobra (inventory-math.surplusValue, ADR-0007 §5) é a MESMA conta que o razão grava (surplusValueCents), inclusive nos empates', () => {
    const cases: Array<[number, number, number]> = [[20_000, 22_000, 30_000], [3_000, 1_000, 1_000], [2_000, 667, 1_000], [5, 1, 1], [7, 5, 3], [999, 1, 500], [1, 1, 1]];
    for (let seed = 1; seed <= 200; seed += 1) cases.push([(seed * 7_919) % 50_000 + 1, (seed * 104_729) % 900_000, (seed * 15_485_863) % 30_000 + 1]);
    for (const [qtyMilli, valueCents, surplus] of cases) {
      expect(surplusValue({ qtyMilli, valueCents }, surplus).valueCents, `${qtyMilli}/${valueCents} + ${surplus}`).toBe(surplusValueCents({ qtyMilli, valueCents }, surplus));
    }
  });

  it('pedidos ao razão: count_adjustment com sentido, lote/lote novo, origem contagem e chave contagem:<inventário>:<linha>', () => {
    const requests = countMovementRequests({ id: 'c-1', locationId: MAIN, reason: null }, [
      { lineId: 'l-1', productId: P, lotId: null, newLot: null, differenceMilli: -2_000 },
      { lineId: 'l-2', productId: LOTTED, lotId: null, newLot: { code: 'N1', expiresOn: '2027-01-01', manufacturedOn: null }, differenceMilli: 1_500 },
      { lineId: 'l-3', productId: Q, lotId: null, newLot: null, differenceMilli: 0 },
    ]);
    expect(requests).toEqual([
      { kind: 'count_adjustment', direction: 'out', productId: P, locationId: MAIN, lotId: null, qtyMilli: 2_000, origin: { kind: 'contagem', id: 'c-1', lineId: 'l-1' },
        effectKey: 'contagem:c-1:l-1', reason: 'Ajuste de inventário (falta)' },
      { kind: 'count_adjustment', direction: 'in', productId: LOTTED, locationId: MAIN, lotId: null, newLot: { code: 'N1', expiresOn: '2027-01-01' }, qtyMilli: 1_500,
        origin: { kind: 'contagem', id: 'c-1', lineId: 'l-2' }, effectKey: 'contagem:c-1:l-2', reason: 'Ajuste de inventário (sobra)' },
    ]);
  });
});
