import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { PENDING_SALE_OUTPUTS_BATCH, PendingSaleOutputsService } from '../api/src/inventory/pending-sale-outputs.service.js';
import { createInMemorySalesInventoryAdapter, saleOutputEffectKey } from '../api/src/inventory/sales-inventory.adapter.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { PendingSaleOutput, PendingSaleOutputsBackend, SaleStockFacts, StockCorrection } from '../api/src/inventory/pending-sale-outputs.service.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * PEND-278: vendas nascidas de orçamento do caixa que ficaram sem a baixa de estoque. A pessoa vê a lista, confere e completa UMA por vez;
 * nada é automático. A baixa sai hoje (o razão não aceita data passada), citando a venda. Por produto, a pessoa escolhe entre tirar e não mexer:
 * com contagem ou acerto depois da venda, ou venda toda devolvida, o padrão é não mexer; sem isso, tirar. Razão e adaptador de verdade, em
 * memória. Dados SINTETICOS.
 */
const scope = { tenantId: 'tenant-278', companyId: 'empresa-278' };
const ACTOR = 'estoquista-278';
const ids = { caneta: randomUUID(), lapis: randomUUID(), conserto: randomUUID(), kit: randomUUID() };

let ledgerRepository: InMemoryStockLedgerRepository;
let ledger: StockLedgerService<unknown>;
let sales: SalesDocument[];
let corrections: Map<string, StockCorrection>;
let returned: Map<string, number>;
let counting: SaleStockFacts['counting'];
let marked: Map<string, string>;
let locked: string[];
let events: AuditEvent[];
let service: PendingSaleOutputsService<unknown>;

const venda = (number: number, items: Array<[string, string]>, extra: Partial<SalesDocument> = {}): SalesDocument => {
  const sale = { id: randomUUID(), number, kind: 'venda', status: 'confirmada', origin: 'pdv', sourceDocumentId: randomUUID(), issueDate: '2026-11-10', partyId: 'p1',
    items: items.map(([itemId, quantity]) => ({ id: randomUUID(), itemId, variantId: null, description: 'Item SINTETICO', quantity })), ...extra } as unknown as SalesDocument;
  sales.push(sale);
  return sale;
};
const onHand = (productId: string) => ledgerRepository.companyRow(scope, productId)?.qtyMilli ?? 0;
const outputsOf = (saleId: string) => ledgerRepository.movements(scope).filter((row) => row.originId === saleId);
/** A escolha padrão da tela, com o que a pessoa mudou. */
const choices = (item: PendingSaleOutput, changed: Record<string, boolean> = {}) => item.lines.map((line) => ({ productId: line.productId, takeFromStock: changed[line.productId] ?? line.takesByDefault }));
const CONTAGEM: StockCorrection = { kind: 'contagem', on: '2026-12-01' };
const context = () => ({ scope, actorId: ACTOR, audit: async (event: AuditEvent) => { events.push(event); } });
const errorOf = async (work: Promise<unknown>) => work.then(() => { throw new Error('esperava erro'); }, (error: unknown) => error as { code?: string; statusCode?: number; message: string });

beforeEach(async () => {
  ledgerRepository = new InMemoryStockLedgerRepository();
  ledger = new StockLedgerService<unknown>(ledgerRepository, { today: () => '2026-12-26' });
  sales = []; corrections = new Map(); returned = new Map(); counting = new Set(); marked = new Map(); locked = []; events = [];
  ledgerRepository.seedProduct(scope, { productId: ids.caneta, name: 'Caneta', type: 'produto' });
  ledgerRepository.seedProduct(scope, { productId: ids.lapis, name: 'Lápis', type: 'produto' });
  ledgerRepository.seedProduct(scope, { productId: ids.conserto, name: 'Conserto', type: 'servico' });
  ledgerRepository.seedProduct(scope, { productId: ids.kit, name: 'Kit escolar', type: 'kit' });
  const adapter = createInMemorySalesInventoryAdapter(ledgerRepository, { scope, kits: new Map([[ids.kit, [{ productId: ids.lapis, factor4: 20_000 }]]]), actorId: 'quem-vendeu' });
  const open = (sale: SalesDocument) => outputsOf(sale.id).length === 0 && !marked.has(sale.id) && sale.status === 'confirmada';
  const backend: PendingSaleOutputsBackend<unknown> = {
    transaction: (_scope, work) => ledgerRepository.transaction(work),
    auditTransaction: () => undefined,
    candidates: async (_tx, _scope, { after, limit }) => {
      const list = sales.filter(open);
      return list.slice(after === null ? 0 : list.findIndex((sale) => sale.id === after) + 1).slice(0, limit).map((sale) => sale.id);
    },
    lockCandidate: async (_tx, _scope, saleId) => { locked.push(saleId); return sales.some((sale) => sale.id === saleId && open(sale)); },
    sale: async (_scope, saleId) => sales.find((sale) => sale.id === saleId) ?? null,
    customerName: async () => 'Cliente SINTETICO',
    stockFacts: async (_tx, _scope, _saleId, productIds) => ({ corrections, returnedByLine: returned, counting, onHand: new Map(productIds.map((id) => [id, onHand(id)])) }),
    markCompleted: async (_tx, _scope, { saleId, reason }) => { marked.set(saleId, reason); },
  };
  service = new PendingSaleOutputsService<unknown>(backend, adapter);
  const location = await ledger.resolveDefaultSalesLocation(undefined, scope, ACTOR, null);
  for (const productId of [ids.caneta, ids.lapis]) {
    await ledgerRepository.transaction((tx) => ledger.post(tx, scope, ACTOR, [{ kind: 'purchase_receipt', productId, locationId: location.id, lotId: null, qtyMilli: 10_000, valueCents: 10_000,
      origin: { kind: 'teste', id: randomUUID() }, effectKey: `entrada:${randomUUID()}`, reason: 'Compra SINTETICO' } satisfies StockMovementRequest]));
  }
});

describe('PEND-278: vendas sem a baixa de estoque', () => {
  it('a prévia mostra o que falta sair e o saldo de cada produto, junta linhas iguais, abre o kit e não grava nada', async () => {
    const sale = venda(7, [[ids.caneta, '1.5'], [ids.caneta, '2'], [ids.kit, '1'], [ids.conserto, '1']]);
    const { items, next } = await service.preview(scope, null);
    expect(next).toBeNull();
    const livre = { correction: null, returned: null, takesByDefault: true, onHandMilli: 10_000 };
    expect(items).toEqual([{ saleId: sale.id, number: 7, issueDate: '2026-11-10', customerName: 'Cliente SINTETICO', source: 'orcamento_do_caixa', problem: null, previewHash: expect.stringMatching(/^[0-9a-f]{64}$/u), lines: [
      { productId: ids.caneta, productName: 'Caneta', qtyMilli: 3_500, ...livre }, { productId: ids.lapis, productName: 'Lápis', qtyMilli: 2_000, ...livre }] }]);
    expect(onHand(ids.caneta)).toBe(10_000);
    expect([events.length, marked.size]).toEqual([0, 0]);
  });

  it('sem contagem, o padrão é tirar: completa só a venda escolhida, uma vez, com a pessoa e a data da venda no motivo', async () => {
    const [primeira, segunda] = [venda(1, [[ids.caneta, '2']]), venda(2, [[ids.caneta, '3']])];
    const { items } = await service.preview(scope, null);
    await expect(service.complete(context(), primeira.id, items[0]!.previewHash, choices(items[0]!))).resolves.toEqual({ saleId: primeira.id, taken: 1, kept: 0 });
    expect(onHand(ids.caneta)).toBe(8_000);
    expect(outputsOf(segunda.id)).toEqual([]);
    const [saida] = outputsOf(primeira.id);
    expect(saida).toMatchObject({ kind: 'sale_output', effectKey: saleOutputEffectKey(primeira.id, primeira.items[0]!.id), reason: 'Venda nº 1 de 10/11/2026: baixa de estoque completada depois' });
    expect(events).toEqual([expect.objectContaining({ action: 'inventory.pending_sale_output.complete', summary: 'Estoque completado na venda nº 1' })]);
    // Segundo clique, com a mesma lista: não sai de novo.
    expect(await errorOf(service.complete(context(), primeira.id, items[0]!.previewHash, choices(items[0]!)))).toMatchObject({ code: 'INVENTORY_PREVIEW_STALE', statusCode: 409 });
    expect(onHand(ids.caneta)).toBe(8_000);
    expect((await service.preview(scope, null)).items.map((item) => item.number)).toEqual([2]);
  });

  it('contado depois da venda: o padrão é não mexer; a venda sai da lista e não repete', async () => {
    const sale = venda(1, [[ids.caneta, '2']]);
    corrections.set(ids.caneta, CONTAGEM);
    const { items } = await service.preview(scope, null);
    expect(items[0]!.lines[0]).toMatchObject({ correction: CONTAGEM, takesByDefault: false, onHandMilli: 10_000 });
    await expect(service.complete(context(), sale.id, items[0]!.previewHash, choices(items[0]!))).resolves.toEqual({ saleId: sale.id, taken: 0, kept: 1 });
    expect([onHand(ids.caneta), outputsOf(sale.id).length, events.length]).toEqual([10_000, 0, 1]);
    expect(marked.get(sale.id)).toBe('Estoque completado depois da venda: 0 produto(s) com baixa e 1 sem mexer no saldo.');
    expect((await service.preview(scope, null)).items).toEqual([]);
    expect(await errorOf(service.complete(context(), sale.id, items[0]!.previewHash, choices(items[0]!)))).toMatchObject({ code: 'INVENTORY_PREVIEW_STALE' });
    expect(events).toHaveLength(1);
  });

  it('a pessoa muda os dois padrões: tira o que foi contado e não mexe no que não foi', async () => {
    const sale = venda(1, [[ids.caneta, '2'], [ids.lapis, '1']]);
    corrections.set(ids.caneta, { kind: 'ajuste', on: '2026-12-02' });
    const { items } = await service.preview(scope, null);
    expect(items[0]!.lines.map((line) => line.takesByDefault)).toEqual([false, true]);
    await service.complete(context(), sale.id, items[0]!.previewHash, choices(items[0]!, { [ids.caneta]: true, [ids.lapis]: false }));
    expect([onHand(ids.caneta), onHand(ids.lapis)]).toEqual([8_000, 10_000]);
    expect(events[0]!.after).toMatchObject({ lines: [{ productId: ids.caneta, takeFromStock: true }, { productId: ids.lapis, takeFromStock: false }] });
  });

  it('venda toda devolvida: o padrão é não mexer; devolvida em parte: tirar', async () => {
    const toda = venda(1, [[ids.caneta, '2']]);
    const parte = venda(2, [[ids.caneta, '3'], [ids.kit, '2']]);
    returned.set(toda.items[0]!.id, 2_000).set(parte.items[0]!.id, 1_000).set(parte.items[1]!.id, 2_000);
    const { items } = await service.preview(scope, null);
    expect(items.map((item) => item.lines.map((line) => [line.returned, line.takesByDefault]))).toEqual([[['tudo', false]], [['parte', true], ['tudo', false]]]);
  });

  it('contagem em andamento: não completa, e a lista não mostra o saldo', async () => {
    const sale = venda(1, [[ids.caneta, '2'], [ids.lapis, '1']]);
    const antes = (await service.preview(scope, null)).items[0]!;
    counting = new Set([ids.lapis]);
    const { items } = await service.preview(scope, null);
    expect(items[0]).toMatchObject({ lines: [], problem: 'Há uma contagem de estoque em andamento com: Lápis. Aprove ou cancele a contagem antes de completar esta venda.' });
    expect(await errorOf(service.complete(context(), sale.id, antes.previewHash, choices(antes)))).toMatchObject({ code: 'INVENTORY_PREVIEW_STALE' });
    counting = 'all';
    expect((await service.preview(scope, null)).items[0]!.problem).toContain('Caneta, Lápis');
    expect([onHand(ids.caneta), marked.size]).toEqual([10_000, 0]);
  });

  it('contagem aprovada entre a prévia e a confirmação: recusa e nada sai', async () => {
    const sale = venda(1, [[ids.caneta, '2'], [ids.lapis, '1']]);
    const { items } = await service.preview(scope, null);
    corrections.set(ids.caneta, CONTAGEM);
    expect(await errorOf(service.complete(context(), sale.id, items[0]!.previewHash, choices(items[0]!)))).toMatchObject({ code: 'INVENTORY_PREVIEW_STALE' });
    expect(locked).toEqual([sale.id]);
    expect([onHand(ids.lapis), events.length, marked.size]).toEqual([10_000, 0, 0]);
  });

  it('escolha que não cobre exatamente os produtos da venda é recusada', async () => {
    const sale = venda(1, [[ids.caneta, '2'], [ids.lapis, '1']]);
    const item = (await service.preview(scope, null)).items[0]!;
    const [caneta, lapis] = choices(item);
    for (const wrong of [[caneta!], [caneta!, caneta!], [caneta!, lapis!, { productId: ids.kit, takeFromStock: false }]]) {
      expect(await errorOf(service.complete(context(), sale.id, item.previewHash, wrong))).toMatchObject({ code: 'INVENTORY_PREVIEW_STALE' });
    }
    expect([onHand(ids.caneta), onHand(ids.lapis), marked.size]).toEqual([10_000, 10_000, 0]);
  });

  it('sem saldo: recusa em português e nada é gravado; dá para completar sem mexer naquele produto', async () => {
    const sale = venda(1, [[ids.lapis, '1'], [ids.caneta, '11']]);
    const item = (await service.preview(scope, null)).items[0]!;
    const error = await errorOf(service.complete(context(), sale.id, item.previewHash, choices(item)));
    expect(error).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    expect(error.message).toMatch(/^A baixa não foi completada\./u);
    expect([onHand(ids.lapis), onHand(ids.caneta), events.length, marked.size]).toEqual([10_000, 10_000, 0, 0]);
    await service.complete(context(), sale.id, item.previewHash, choices(item, { [ids.caneta]: false }));
    expect([onHand(ids.lapis), onHand(ids.caneta)]).toEqual([9_000, 10_000]);
  });

  it('venda com item fora do catálogo aparece com o motivo e não derruba a lista', async () => {
    const quebrada = venda(1, [[randomUUID(), '1']]);
    venda(2, [[ids.caneta, '1']]);
    const { items } = await service.preview(scope, null);
    expect(items.map((item) => [item.number, item.problem === null])).toEqual([[1, false], [2, true]]);
    expect(items[0]!.problem).toContain('não está no catálogo');
    expect(await errorOf(service.complete(context(), quebrada.id, items[0]!.previewHash, []))).toMatchObject({ code: 'INVENTORY_PRODUCT_NOT_FOUND' });
  });

  it('lê em páginas e diz onde continuar', async () => {
    for (let n = 1; n <= PENDING_SALE_OUTPUTS_BATCH + 1; n += 1) venda(n, [[ids.caneta, '1']]);
    const primeira = await service.preview(scope, null);
    expect([primeira.items.length, primeira.next]).toEqual([PENDING_SALE_OUTPUTS_BATCH, sales[PENDING_SALE_OUTPUTS_BATCH - 1]!.id]);
    const segunda = await service.preview(scope, primeira.next);
    expect([segunda.items.length, segunda.next]).toEqual([1, null]);
  });
});
