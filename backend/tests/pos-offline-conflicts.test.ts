import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InventoryLedgerError } from '../api/src/inventory/ledger/index.js';
import { NOW, OPENED_AT, fakeOfflineSync } from './helpers/pos-offline-sync-fake.js';
import { KIT, PARTE, PRODUTO, SERVICO, locationId } from './helpers/pos-sale-v2-fake.js';

/*
 * F5-D6: tabela de conflitos da ADR-0008 §2.8 (autoridade do servidor, sem last-write-wins): sem saldo → pendência de estoque de
 * TODOS os itens (SAVEPOINT em volta do razão, nada negativo); preço diferente → vale o cobrado; item fora do catálogo → nome
 * gravado e sem baixa; turno fechado por fechamento forçado → late_sync sem mudar o fechamento; relógio fora da janela → aceita
 * com a data limitada; "baixar agora" pelo custo do momento (o razão calcula).
 */
const insufficient = () => new InventoryLedgerError('INVENTORY_INSUFFICIENT_STOCK', undefined, { productId: PRODUTO, availableQtyMilli: 0 });

async function failure(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number }> {
  return promise.then(() => { throw new Error('esperava erro'); }, (error: { code?: string; statusCode?: number }) => error);
}

describe('F5-D6: conflitos na sincronização', () => {
  it('venda sem saldo vira pendência de todos os itens e não grava negativo', async () => {
    const env = fakeOfflineSync({ stockError: insufficient() });
    await env.register();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale({
      items: [{ productId: PRODUTO, qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0, name: 'Caneta SINTETICO' },
        { productId: KIT, qtyMilli: 1000, unitPriceCents: 10000, discountCents: 0, name: 'Kit SINTETICO' }],
      payments: [{ method: 'dinheiro', amountCents: 13333 }], changeCents: 0,
    }));
    expect(result).toMatchObject({ state: 'pendencia_estoque', replayed: false });
    expect(result.conflicts).toEqual([expect.objectContaining({ kind: 'estoque', productIds: [PRODUTO.toLowerCase()] })]);
    // O razão foi chamado UMA vez (tudo ou nada) dentro do savepoint, que voltou: nenhuma saída gravada.
    expect(env.log.filter((entry) => entry.startsWith('postStock'))).toHaveLength(1);
    // Os dois marcadores precisam existir (um -1 não pode passar na ordem) e o razão roda ENTRE eles.
    expect(env.log).toContain('savepoint');
    expect(env.log).toContain('rollback-to-savepoint');
    const postStockAt = env.log.findIndex((entry) => entry.startsWith('postStock'));
    expect(env.log.indexOf('savepoint')).toBeLessThan(postStockAt);
    expect(postStockAt).toBeLessThan(env.log.indexOf('rollback-to-savepoint'));
    expect(env.posted).toHaveLength(0);
    expect(env.requests).toHaveLength(0);
    // A venda existe, concluída, com TODOS os itens pendentes; o turno foi travado depois do savepoint.
    const sale = env.sales.get(result.saleId!)!;
    expect(sale.status).toBe('concluida');
    expect(sale.items.map((item) => item.stockPending)).toEqual([true, true]);
    expect(env.log.indexOf('rollback-to-savepoint')).toBeLessThan(env.log.indexOf('shift:share'));
    expect([...env.offline.values()][0]).toMatchObject({ state: 'pendencia_estoque' });
    expect(env.audits).toContain('pos.offline_sale.pending');
  });

  it('venda ONLINE sem saldo continua recusada inteira (a pendência é só da venda que já aconteceu offline)', async () => {
    const env = fakeOfflineSync({ stockError: insufficient() });
    const { SaleV2Service } = await import('../api/src/pos/sales-v2/index.js');
    const { offline: _offline, ...online } = env.sale();
    expect(await failure(new SaleV2Service(env.backend.sales).finalize(env.ctx(), { ...online, items: online.items.map(({ name: _name, ...item }) => item) })))
      .toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409 });
  });

  it('preço diferente grava o cobrado e a divergência (catálogo − cobrado, por unidade)', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale({
      items: [{ productId: PRODUTO, qtyMilli: 1000, unitPriceCents: 3000, discountCents: 0, name: 'Caneta SINTETICO' }],
      payments: [{ method: 'pix', amountCents: 3000 }], changeCents: 0,
    }));
    expect(result).toMatchObject({ state: 'aceita' });
    expect(result.conflicts).toEqual([{ kind: 'preco', productId: PRODUTO.toLowerCase(), catalogCents: 3333, chargedCents: 3000, divergenceCents: 333 }]);
    const sale = env.sales.get(result.saleId!)!;
    expect(sale.items[0]).toMatchObject({ unitPriceCents: 3000, priceDivergenceCents: 333, stockPending: false });
    expect(sale.totalCents).toBe(3000);
  });

  it('item fora do catálogo entra com o nome gravado e sem baixa', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const gone = randomUUID();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale({
      items: [{ productId: gone, qtyMilli: 2000, unitPriceCents: 750, discountCents: 0, name: 'Bala de goma SINTETICO' },
        { productId: PRODUTO, qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0, name: 'Caneta SINTETICO' }],
      payments: [{ method: 'dinheiro', amountCents: 4833 }], changeCents: 0,
    }));
    expect(result).toMatchObject({ state: 'pendencia_estoque' });
    expect(result.conflicts).toEqual([{ kind: 'catalogo_ausente', productIds: [gone.toLowerCase()] }]);
    expect(env.log.filter((entry) => entry.startsWith('postStock'))).toHaveLength(0);
    const sale = env.sales.get(result.saleId!)!;
    expect(sale.items[0]).toMatchObject({ productId: gone.toLowerCase(), name: 'Bala de goma SINTETICO', unitPriceCents: 750, stockPending: true });
    expect(sale.items[1]).toMatchObject({ stockPending: true });
  });

  it('baixar agora usa o custo do momento (o razão calcula; nada de valueCents) e tira a pendência; prévia velha → 409', async () => {
    const env = fakeOfflineSync({ stockError: insufficient() });
    await env.register();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale());
    const offlineSaleId = result.offlineSaleId;
    // O saldo chegou.
    delete env.saleOptions.stockError;
    const preview = await env.service.resolvePreview(env.ctx(), offlineSaleId);
    expect(preview).toMatchObject({ offlineSale: { state: 'pendencia_estoque' }, stockNowPreviewHash: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    expect(await failure(env.service.resolvePending(env.ctx(), offlineSaleId, { kind: 'baixar_agora' }, 'f'.repeat(64)))).toMatchObject({ code: 'POS_OFFLINE_PREVIEW_STALE', statusCode: 409 });
    env.log.length = 0;
    await env.service.resolvePending(env.ctx(), offlineSaleId, { kind: 'baixar_agora' }, preview.stockNowPreviewHash);
    expect(env.requests).toHaveLength(1);
    expect(env.requests[0]![0]).toMatchObject({ kind: 'pos_sale', productId: PRODUTO.toLowerCase(), locationId, qtyMilli: 1500, origin: { kind: 'pdv_venda', id: result.saleId } });
    expect(env.requests[0]![0]!.valueCents).toBeUndefined();
    const order = ['offlineSale:update', 'sale:update', 'postStock:pos_sale', 'markItemsStocked', 'resolve:baixada'];
    const positions = order.map((step) => env.log.indexOf(step));
    expect(positions.every((position) => position >= 0), JSON.stringify(env.log)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(env.offline.get(offlineSaleId)).toMatchObject({ state: 'aceita', resolution: 'baixada', resolvedBy: 'caixa-1' });
    expect(env.stocked).toEqual([result.saleId]);
    expect(env.audits).toContain('pos.offline_sale.resolved');
    // Resolver de novo → 409 (já resolvida).
    expect(await failure(env.service.resolvePending(env.ctx(), offlineSaleId, { kind: 'baixar_agora' }, preview.stockNowPreviewHash))).toMatchObject({ code: 'POS_OFFLINE_SALE_NOT_PENDING', statusCode: 409 });
  });

  it('estornar a pendência cancela a venda (prévia do cancelamento da D3) e marca a resolução', async () => {
    const env = fakeOfflineSync({ stockError: insufficient() });
    await env.register();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale());
    const preview = await env.service.resolvePreview(env.ctx(), result.offlineSaleId);
    expect(preview.cancelPreview).toMatchObject({ refundCashCents: 5000 });
    await env.service.resolvePending(env.ctx(), result.offlineSaleId, { kind: 'estornar', reason: 'Mercadoria não existia no estoque SINTETICO' }, preview.cancelPreview!.previewHash);
    expect(env.sales.get(result.saleId!)!.status).toBe('cancelada');
    expect(env.offline.get(result.offlineSaleId)).toMatchObject({ resolution: 'estornada' });
    // Nenhum estorno de estoque: a venda pendente nunca baixou.
    expect(env.log.filter((entry) => entry === 'postStock:pos_reversal')).toHaveLength(0);
  });

  it('venda após fechamento forçado entra como late_sync sem mudar o fechamento', async () => {
    const env = fakeOfflineSync({ shiftUnderLock: { status: 'fechado' }, closedAt: '2026-12-14T12:45:00.000Z' });
    await env.register();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale({ offline: { soldAt: '2026-12-14T12:40:00.000Z' } }));
    expect(result).toMatchObject({ state: 'aceita', lateSync: true });
    expect([...env.offline.values()][0]).toMatchObject({ lateSync: true });
    expect(env.events).toHaveLength(1);
    expect(env.events[0]).toMatchObject({ saleId: result.saleId, payload: expect.objectContaining({ totalCents: 5000 }) });
    // O fechamento gravado não muda: nenhuma escrita no turno além do evento só-inserção.
    expect(env.log.some((entry) => /updateShift|closing/u.test(entry))).toBe(false);
  });

  it('venda feita antes do início do fechamento (turno fechando) é aceita normalmente', async () => {
    const env = fakeOfflineSync({ shiftUnderLock: { status: 'fechando' } });
    await env.register();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale());
    expect(result).toMatchObject({ state: 'aceita', lateSync: false });
    expect(env.events).toHaveLength(0);
  });

  it('relógio do aparelho fora da janela do turno → aceita com relogio_divergente e a data de negócio limitada à janela', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const early = await env.service.submit(env.ctx(), env.deviceId, env.sale({ offline: { soldAt: '2026-12-13T09:00:00.000Z' } }));
    expect(early).toMatchObject({ state: 'aceita' });
    expect(early.conflicts).toEqual([{ kind: 'relogio_divergente', declaredSoldAt: '2026-12-13T09:00:00.000Z', businessSoldAt: OPENED_AT }]);
    expect(env.soldAt.get(early.saleId!)).toBe(OPENED_AT);
    // Dentro da tolerância de 5 minutos antes da abertura: sem conflito, a data declarada vale.
    const tolerated = await env.service.submit(env.ctx(), env.deviceId, env.sale({ offline: { soldAt: '2026-12-14T10:57:00.000Z' } }));
    expect(tolerated.conflicts).toEqual([]);
    expect(env.soldAt.get(tolerated.saleId!)).toBe('2026-12-14T10:57:00.000Z');
  });

  it('venda que o aparelho data depois do fechamento do turno: aceita com o aviso, na hora em que chegou', async () => {
    const closedAt = '2026-12-14T12:30:00.000Z';
    const env = fakeOfflineSync({ shiftUnderLock: { status: 'fechado' }, closedAt });
    await env.register();
    const declared = '2026-12-14T12:50:00.000Z';
    const late = await env.service.submit(env.ctx(), env.deviceId, env.sale({ offline: { soldAt: declared } }));
    expect(late).toMatchObject({ state: 'aceita', conflicts: [{ kind: 'relogio_divergente', declaredSoldAt: declared, businessSoldAt: NOW }] });
    expect(env.soldAt.get(late.saleId!)).toBe(NOW);
    // Até 5 minutos é diferença de relógio: vale a hora declarada, sem aviso.
    const near = await env.service.submit(env.ctx(), env.deviceId, env.sale({ offline: { soldAt: '2026-12-14T12:33:00.000Z' } }));
    expect([near.conflicts, env.soldAt.get(near.saleId!)]).toEqual([[], '2026-12-14T12:33:00.000Z']);
  });

  it('kit offline baixa os componentes; serviço não baixa', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale({
      items: [{ productId: KIT, qtyMilli: 1000, unitPriceCents: 10000, discountCents: 0, name: 'Kit SINTETICO' },
        { productId: SERVICO, qtyMilli: 1000, unitPriceCents: 500, discountCents: 0, name: 'Embrulho SINTETICO' }],
      payments: [{ method: 'dinheiro', amountCents: 10500 }], changeCents: 0,
    }));
    expect(result).toMatchObject({ state: 'aceita' });
    // Uma chamada ao razão, só com os componentes do kit: o serviço da MESMA venda não vira pedido de estoque.
    expect(env.requests).toHaveLength(1);
    expect(env.requests[0]!.map((request) => [request.kind, request.productId, request.qtyMilli])).toEqual([['pos_sale', PARTE, 2000]]);
    expect(env.requests.flat().some((request) => request.productId.toLowerCase() === SERVICO.toLowerCase())).toBe(false);
    // O serviço está na venda gravada (não sumiu), sem pendência de estoque.
    const sale = env.sales.get(result.saleId!)!;
    expect(sale.items.map((item) => item.productId)).toContain(SERVICO.toLowerCase());
  });
});
