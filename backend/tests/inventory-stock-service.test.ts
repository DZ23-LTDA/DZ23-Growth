import { describe, expect, it } from 'vitest';

import { crossesMinimumStock, expandInventoryStockItems, InventoryStockService } from '../api/src/inventory/inventory-stock.service.js';
import type { StockProductRow } from '../api/src/inventory/inventory-stock.service.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { DatabaseClient } from '../api/src/database/connection/client.js';

/*
 * F2-I3: o estoque lê o catálogo novo (catalog_items/variações/componentes de kit) e o saldo da empresa
 * em inventory_item_stock — nunca workspace_records.products. As asserções de antes (baixa consolidada,
 * mínimo, idempotência, serviço sem saldo, saldo insuficiente, produto ausente, estorno único,
 * movimento manual, unidade, kit, preço) continuam, agora com as linhas do catálogo.
 */
class FakeDatabaseClient {
  readonly responses: Array<{ rows: Array<Record<string, unknown>> }> = [];
  readonly statements: string[] = [];
  executions = 0;
  async execute(query: { queryChunks?: unknown[] }) {
    this.executions += 1;
    this.statements.push(sqlText(query));
    return this.responses.shift() ?? { rows: [] };
  }
}
function sqlText(query: { queryChunks?: unknown[] }): string {
  return (query.queryChunks ?? []).map((chunk) => {
    if (chunk && typeof chunk === 'object' && 'value' in chunk && Array.isArray((chunk as { value: unknown }).value)) return ((chunk as { value: string[] }).value).join('');
    return '';
  }).join('?');
}
function database(fake: FakeDatabaseClient) {
  return {
    getClient: () => fake,
    withTenantScope: <T>(_scope: unknown, handler: (client: FakeDatabaseClient) => Promise<T>) => handler(fake),
    transactions: () => ({ run: <T>(handler: (input: { client: FakeDatabaseClient }) => Promise<T>) => handler({ client: fake }) }),
  } as unknown as DatabaseService;
}
const scope = { tenantId: 'tenant-id', companyId: 'company-id' };
const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const KIT_ID = '22222222-2222-4222-8222-222222222222';
const SERVICE_ID = '33333333-3333-4333-8333-333333333333';
const item = { productId: PRODUCT_ID, name: 'Produto', unitPrice: 10, quantity: 2 };
const catalogRow = { id: PRODUCT_ID, item_id: PRODUCT_ID, variant_id: null, type: 'produto', name: 'Produto', price: '10.00' };
const stockRow = (stock: string, min: string | null = null) => ({ product_id: PRODUCT_ID, stock, min_stock: min });

describe('InventoryStockService (catálogo novo)', () => {
  it('baixa os itens consolidados do saldo do catálogo e avisa ao cruzar o mínimo', async () => {
    const fake = new FakeDatabaseClient();
    // efeito? · catálogo · cria linha de saldo · trava saldo · grava saldo · movimento
    fake.responses.push({ rows: [] }, { rows: [catalogRow] }, { rows: [] }, { rows: [stockRow('10.000', '9')] }, { rows: [] }, { rows: [] });
    const service = new InventoryStockService();
    await expect(service.decrementForPosSale({ db: fake as unknown as DatabaseClient, ...scope, saleId: 'sale-id', effectKey: 'sale-effect', items: [item, { ...item, quantity: 1 }], actorId: 'user-id', reason: 'Venda' }))
      .resolves.toEqual({ items: [{ ...item, quantity: 3 }], lowStockProductIds: [PRODUCT_ID] });
    expect(fake.executions).toBe(6);
    expect(fake.statements.join('\n')).not.toMatch(/workspace_records/u);
    expect(fake.statements[1]).toMatch(/public\.catalog_items/u);
    expect(fake.statements[2]).toMatch(/INSERT INTO public\.inventory_item_stock/u);
    expect(fake.statements[3]).toMatch(/FROM public\.inventory_item_stock[\s\S]*FOR UPDATE/u);
    expect(fake.statements[4]).toMatch(/UPDATE public\.inventory_item_stock/u);
  });

  it('é idempotente, não baixa serviço e recusa saldo insuficiente ou item fora do catálogo', async () => {
    const duplicate = new FakeDatabaseClient(); duplicate.responses.push({ rows: [{ exists: 1 }] });
    await expect(new InventoryStockService().decrementForPosSale({ db: duplicate as unknown as DatabaseClient, ...scope, effectKey: 'duplicate', items: [item], actorId: 'user-id', reason: 'Venda' })).resolves.toEqual({ items: [], lowStockProductIds: [] });

    const serviceItem = { ...item, productId: SERVICE_ID };
    const service = new FakeDatabaseClient(); service.responses.push({ rows: [] }, { rows: [{ ...catalogRow, id: SERVICE_ID, item_id: SERVICE_ID, type: 'servico' }] });
    await expect(new InventoryStockService().decrementForPosSale({ db: service as unknown as DatabaseClient, ...scope, effectKey: 'service', items: [serviceItem], actorId: 'user-id', reason: 'Venda' })).resolves.toEqual({ items: [serviceItem], lowStockProductIds: [] });
    expect(service.executions).toBe(2);

    const insufficient = new FakeDatabaseClient();
    insufficient.responses.push({ rows: [] }, { rows: [catalogRow] }, { rows: [] }, { rows: [stockRow('1.000')] });
    await expect(new InventoryStockService().decrementForPosSale({ db: insufficient as unknown as DatabaseClient, ...scope, effectKey: 'low', items: [item], actorId: 'user-id', reason: 'Venda' })).rejects.toMatchObject({ code: 'POS_INSUFFICIENT_STOCK' });

    // Item novo do catálogo sem nenhuma entrada: saldo zero (linha criada zerada), não vende sem estoque.
    const fresh = new FakeDatabaseClient();
    fresh.responses.push({ rows: [] }, { rows: [catalogRow] }, { rows: [] }, { rows: [stockRow('0.000')] });
    await expect(new InventoryStockService().decrementForPosSale({ db: fresh as unknown as DatabaseClient, ...scope, effectKey: 'fresh', items: [item], actorId: 'user-id', reason: 'Venda' })).rejects.toMatchObject({ code: 'POS_INSUFFICIENT_STOCK', statusCode: 409 });

    const missing = new FakeDatabaseClient(); missing.responses.push({ rows: [] }, { rows: [] });
    await expect(new InventoryStockService().decrementForPosSale({ db: missing as unknown as DatabaseClient, ...scope, effectKey: 'missing', items: [item], actorId: 'user-id', reason: 'Venda' })).rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND' });

    const priceChanged = new FakeDatabaseClient(); priceChanged.responses.push({ rows: [] }, { rows: [{ ...catalogRow, price: '12.00' }] });
    await expect(new InventoryStockService().decrementForPosSale({ db: priceChanged as unknown as DatabaseClient, ...scope, effectKey: 'price', items: [item], actorId: 'user-id', reason: 'Venda' })).rejects.toMatchObject({ code: 'POS_PRODUCT_PRICE_MISMATCH' });
  });

  it('kit baixa os componentes do catálogo (quantidade × componente)', async () => {
    const fake = new FakeDatabaseClient();
    fake.responses.push(
      { rows: [] },
      { rows: [{ id: KIT_ID, item_id: KIT_ID, variant_id: null, type: 'kit', name: 'Kit', price: '30.00' }] },
      { rows: [{ kit_id: KIT_ID, product_id: PRODUCT_ID, quantity: '2.0000' }] },
      { rows: [catalogRow] },
      { rows: [] },
      { rows: [stockRow('10.000')] },
      { rows: [] }, { rows: [] },
    );
    const effect = await new InventoryStockService().decrementForPosSale({ db: fake as unknown as DatabaseClient, ...scope, effectKey: 'kit', items: [{ productId: KIT_ID, name: 'Kit', unitPrice: 30, quantity: 2 }], actorId: 'user-id', reason: 'Venda' });
    expect(effect.items).toEqual([{ productId: PRODUCT_ID, name: 'Produto', unitPrice: 10, quantity: 4 }]);
    expect(fake.statements[2]).toMatch(/public\.catalog_kit_components/u);
    expect(fake.executions).toBe(8);
  });

  it('estorna uma venda original só uma vez', async () => {
    const fake = new FakeDatabaseClient();
    fake.responses.push({ rows: [] }, { rows: [{ exists: 1 }] }, { rows: [catalogRow] }, { rows: [] }, { rows: [stockRow('5.000')] }, { rows: [] }, { rows: [] });
    await expect(new InventoryStockService().reversePosSale({ db: fake as unknown as DatabaseClient, ...scope, saleId: 'sale-id', effectKey: 'reversal', originalEffectKey: 'sale-effect', items: [item], actorId: 'user-id', reason: 'Cancelamento' })).resolves.toBeUndefined();
    expect(fake.executions).toBe(7);
    expect(fake.statements[5]).toMatch(/UPDATE public\.inventory_item_stock/u);

    const absent = new FakeDatabaseClient(); absent.responses.push({ rows: [] }, { rows: [] });
    await expect(new InventoryStockService().reversePosSale({ db: absent as unknown as DatabaseClient, ...scope, effectKey: 'reversal', originalEffectKey: 'missing', items: [item], actorId: 'user-id', reason: 'Cancelamento' })).resolves.toBeUndefined();
  });

  it('registra entrada, saída e ajuste manuais idempotentes e lista os movimentos', async () => {
    const existingRow = { id: 'movement-id', product_id: PRODUCT_ID, movement_type: 'entry', quantity: '2', previous_stock: '8', resulting_stock: '10', reason: 'Reposição', effect_key: 'manual', created_at: new Date('2026-07-30T10:00:00.000Z') };
    const existing = new FakeDatabaseClient(); existing.responses.push({ rows: [] }, { rows: [existingRow] });
    await expect(new InventoryStockService(database(existing)).recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'entrada', quantity: 2, actorId: 'user-id', idempotencyKey: 'idem' })).resolves.toMatchObject({ type: 'entrada', quantity: 2 });

    for (const type of ['entrada', 'saida', 'ajuste'] as const) {
      // trava · efeito? · catálogo · cria saldo · trava saldo · grava saldo · movimento
      const fake = new FakeDatabaseClient(); fake.responses.push({ rows: [] }, { rows: [] }, { rows: [catalogRow] }, { rows: [] }, { rows: [stockRow('10.000')] }, { rows: [] }, { rows: [] });
      await expect(new InventoryStockService(database(fake)).recordManualMovement({ ...scope, productId: PRODUCT_ID, type, quantity: 2, actorId: 'user-id', idempotencyKey: type })).resolves.toMatchObject({ productId: PRODUCT_ID, type, quantity: expect.any(Number) });
      expect(fake.statements.join('\n')).not.toMatch(/workspace_records/u);
    }

    const list = new FakeDatabaseClient(); list.responses.push({ rows: [existingRow, { ...existingRow, id: 'output-id', movement_type: 'pos_sale', quantity: '-1' }] });
    await expect(new InventoryStockService(database(list)).listMovements({ ...scope, productId: PRODUCT_ID })).resolves.toEqual([expect.objectContaining({ type: 'entrada' }), expect.objectContaining({ type: 'saida' })]);
  });

  it('atualiza o saldo da unidade e o da empresa na mesma transação', async () => {
    const fake = new FakeDatabaseClient();
    fake.responses.push(
      { rows: [] }, { rows: [] }, { rows: [catalogRow] }, { rows: [] }, { rows: [stockRow('4.000')] },
      { rows: [] }, { rows: [{ stock: '4.000' }] },
      { rows: [] }, { rows: [] }, { rows: [] },
    );
    const movement = await new InventoryStockService(database(fake)).recordManualMovement({
      ...scope, businessUnitId: '44444444-4444-4444-8444-444444444444', productId: PRODUCT_ID,
      type: 'entrada', quantity: 2, actorId: 'user-id', idempotencyKey: 'unit-entry',
    });

    expect(movement).toMatchObject({
      businessUnitId: '44444444-4444-4444-8444-444444444444', previousStock: 4, resultingStock: 6,
    });
    expect(fake.executions).toBe(10);
  });

  it('recusa movimento manual de serviço ou kit, saldo negativo, item ausente e falta de banco', async () => {
    await expect(new InventoryStockService().recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'entrada', quantity: 1, actorId: 'user-id', idempotencyKey: 'x' })).rejects.toThrow('INVENTORY_DATABASE_REQUIRED');
    await expect(new InventoryStockService().listMovements(scope)).rejects.toThrow('INVENTORY_DATABASE_REQUIRED');
    for (const type of ['servico', 'kit']) {
      const fake = new FakeDatabaseClient(); fake.responses.push({ rows: [] }, { rows: [] }, { rows: [{ ...catalogRow, type }] });
      await expect(new InventoryStockService(database(fake)).recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'entrada', quantity: 1, actorId: 'user-id', idempotencyKey: type })).rejects.toMatchObject({ code: 'INVENTORY_SERVICE_ITEM_UNSUPPORTED' });
    }
    const negative = new FakeDatabaseClient(); negative.responses.push({ rows: [] }, { rows: [] }, { rows: [catalogRow] }, { rows: [] }, { rows: [stockRow('1.000')] });
    await expect(new InventoryStockService(database(negative)).recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'saida', quantity: 2, actorId: 'user-id', idempotencyKey: 'negative' })).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    const absent = new FakeDatabaseClient(); absent.responses.push({ rows: [] }, { rows: [] }, { rows: [] });
    await expect(new InventoryStockService(database(absent)).recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'entrada', quantity: 1, actorId: 'user-id', idempotencyKey: 'absent' })).rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND' });
  });
});

describe('cálculos do estoque sobre o catálogo', () => {
  const product = (id: string, type: StockProductRow['type'], priceCents: number, name = id): StockProductRow => ({ id, itemId: id, type, name, priceCents });

  it('expande kit, consolida componentes e confere o preço do catálogo', () => {
    const products = new Map([[KIT_ID, product(KIT_ID, 'kit', 3000, 'Kit')], [PRODUCT_ID, product(PRODUCT_ID, 'produto', 1000, 'Produto')]]);
    const components = new Map([[KIT_ID, [{ productId: PRODUCT_ID, quantity: 2 }]]]);
    expect(expandInventoryStockItems(products, components, [{ productId: KIT_ID, name: 'Kit', unitPrice: 30, quantity: 2 }])).toEqual([{ ...item, quantity: 4 }]);
    expect(() => expandInventoryStockItems(products, components, [{ productId: KIT_ID, name: 'Kit', unitPrice: 31, quantity: 1 }])).toThrow('price changed');
    expect(() => expandInventoryStockItems(products, new Map(), [{ productId: KIT_ID, name: 'Kit', unitPrice: 30, quantity: 1 }])).toThrow('has no components');
    const withService = new Map([...products, [SERVICE_ID, product(SERVICE_ID, 'servico', 500)]]);
    expect(() => expandInventoryStockItems(withService, new Map([[KIT_ID, [{ productId: SERVICE_ID, quantity: 1 }]]]), [{ productId: KIT_ID, name: 'Kit', unitPrice: 30, quantity: 1 }])).toThrow('invalid component');
  });

  it('variação vende pelo id da variação com o preço dela', () => {
    const variant: StockProductRow = { id: SERVICE_ID, itemId: PRODUCT_ID, variantId: SERVICE_ID, type: 'produto', name: 'Camiseta', priceCents: 7990 };
    expect(expandInventoryStockItems(new Map([[SERVICE_ID, variant]]), new Map(), [{ productId: SERVICE_ID, name: 'Camiseta', unitPrice: 79.9, quantity: 1 }])).toEqual([{ productId: SERVICE_ID, name: 'Camiseta', unitPrice: 79.9, quantity: 1 }]);
  });

  it('detecta só a primeira passagem pelo mínimo', () => {
    expect(crossesMinimumStock(10, 5, 5)).toBe(true);
    expect(crossesMinimumStock(5, 4, 5)).toBe(false);
    expect(crossesMinimumStock(10, 9, undefined)).toBe(false);
  });
});
