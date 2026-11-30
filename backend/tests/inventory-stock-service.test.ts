import { describe, expect, it } from 'vitest';

import { crossesMinimumStock, effectiveCatalogPrice, expandInventoryStockItems, InventoryStockService } from '../api/src/inventory/inventory-stock.service.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { DatabaseClient } from '../api/src/database/connection/client.js';

class FakeDatabaseClient {
  readonly responses: Array<{ rows: Array<Record<string, unknown>> }> = [];
  executions = 0;
  async execute() { this.executions += 1; return this.responses.shift() ?? { rows: [] }; }
}
function database(fake: FakeDatabaseClient) {
  return {
    getClient: () => fake,
    withTenantScope: <T>(_scope: unknown, handler: (client: FakeDatabaseClient) => Promise<T>) => handler(fake),
    transactions: () => ({ run: <T>(handler: (input: { client: FakeDatabaseClient }) => Promise<T>) => handler({ client: fake }) }),
  } as unknown as DatabaseService;
}
const scope = { tenantId: 'tenant-id', companyId: 'company-id' };
const item = { productId: 'product-id', name: 'Produto', unitPrice: 10, quantity: 2 };
const product = { id: item.productId, data: { name: item.name, catalogType: 'product', retailKind: 'simple', price: 10, stock: 10, minStock: 9 } };

describe('InventoryStockService', () => {
  it('decrements consolidated POS items and reports crossing minimum stock', async () => {
    const fake = new FakeDatabaseClient();
    fake.responses.push({ rows: [] }, { rows: [product] }, { rows: [product] }, { rows: [] }, { rows: [] });
    const service = new InventoryStockService();
    await expect(service.decrementForPosSale({ db: fake as unknown as DatabaseClient, ...scope, saleId: 'sale-id', effectKey: 'sale-effect', items: [item, { ...item, quantity: 1 }], actorId: 'user-id', reason: 'Venda' })).resolves.toEqual({ items: [{ ...item, quantity: 3 }], lowStockProductIds: [item.productId] });
    expect(fake.executions).toBe(5);
  });

  it('is idempotent, skips services and rejects insufficient or invalid catalog stock', async () => {
    const duplicate = new FakeDatabaseClient(); duplicate.responses.push({ rows: [{ exists: 1 }] });
    await expect(new InventoryStockService().decrementForPosSale({ db: duplicate as unknown as DatabaseClient, ...scope, effectKey: 'duplicate', items: [item], actorId: 'user-id', reason: 'Venda' })).resolves.toEqual({ items: [], lowStockProductIds: [] });

    const serviceItem = { ...product, data: { ...product.data, catalogType: 'service' } };
    const service = new FakeDatabaseClient(); service.responses.push({ rows: [] }, { rows: [serviceItem] }, { rows: [serviceItem] });
    await expect(new InventoryStockService().decrementForPosSale({ db: service as unknown as DatabaseClient, ...scope, effectKey: 'service', items: [item], actorId: 'user-id', reason: 'Venda' })).resolves.toMatchObject({ lowStockProductIds: [] });

    const insufficient = new FakeDatabaseClient(); const low = { ...product, data: { ...product.data, stock: 1 } };
    insufficient.responses.push({ rows: [] }, { rows: [low] }, { rows: [low] });
    await expect(new InventoryStockService().decrementForPosSale({ db: insufficient as unknown as DatabaseClient, ...scope, effectKey: 'low', items: [item], actorId: 'user-id', reason: 'Venda' })).rejects.toMatchObject({ code: 'POS_INSUFFICIENT_STOCK' });

    const missing = new FakeDatabaseClient(); missing.responses.push({ rows: [] }, { rows: [] }, { rows: [] });
    await expect(new InventoryStockService().decrementForPosSale({ db: missing as unknown as DatabaseClient, ...scope, effectKey: 'missing', items: [item], actorId: 'user-id', reason: 'Venda' })).rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND' });
  });

  it('reverses an original sale only once', async () => {
    const fake = new FakeDatabaseClient();
    fake.responses.push({ rows: [] }, { rows: [{ exists: 1 }] }, { rows: [product] }, { rows: [] }, { rows: [] });
    await expect(new InventoryStockService().reversePosSale({ db: fake as unknown as DatabaseClient, ...scope, saleId: 'sale-id', effectKey: 'reversal', originalEffectKey: 'sale-effect', items: [item], actorId: 'user-id', reason: 'Cancelamento' })).resolves.toBeUndefined();
    expect(fake.executions).toBe(5);

    const absent = new FakeDatabaseClient(); absent.responses.push({ rows: [] }, { rows: [] });
    await expect(new InventoryStockService().reversePosSale({ db: absent as unknown as DatabaseClient, ...scope, effectKey: 'reversal', originalEffectKey: 'missing', items: [item], actorId: 'user-id', reason: 'Cancelamento' })).resolves.toBeUndefined();
  });

  it('records idempotent manual entries, outputs and adjustments and lists their views', async () => {
    const existingRow = { id: 'movement-id', product_id: item.productId, movement_type: 'entry', quantity: '2', previous_stock: '8', resulting_stock: '10', reason: 'Reposição', effect_key: 'manual', created_at: new Date('2026-07-30T10:00:00.000Z') };
    const existing = new FakeDatabaseClient(); existing.responses.push({ rows: [] }, { rows: [existingRow] });
    await expect(new InventoryStockService(database(existing)).recordManualMovement({ ...scope, productId: item.productId, type: 'entrada', quantity: 2, actorId: 'user-id', idempotencyKey: 'idem' })).resolves.toMatchObject({ type: 'entrada', quantity: 2 });

    for (const type of ['entrada', 'saida', 'ajuste'] as const) {
      const fake = new FakeDatabaseClient(); fake.responses.push({ rows: [] }, { rows: [] }, { rows: [product] }, { rows: [] }, { rows: [] });
      await expect(new InventoryStockService(database(fake)).recordManualMovement({ ...scope, productId: item.productId, type, quantity: 2, actorId: 'user-id', idempotencyKey: type })).resolves.toMatchObject({ productId: item.productId, type, quantity: expect.any(Number) });
    }

    const list = new FakeDatabaseClient(); list.responses.push({ rows: [existingRow, { ...existingRow, id: 'output-id', movement_type: 'pos_sale', quantity: '-1' }] });
    await expect(new InventoryStockService(database(list)).listMovements({ ...scope, productId: item.productId })).resolves.toEqual([expect.objectContaining({ type: 'entrada' }), expect.objectContaining({ type: 'saida' })]);
  });

  it('updates a Business Unit balance and the compatible company ledger in one transaction', async () => {
    const fake = new FakeDatabaseClient();
    fake.responses.push(
      { rows: [] }, { rows: [] }, { rows: [product] }, { rows: [] }, { rows: [{ stock: '4.000' }] },
      { rows: [] }, { rows: [] }, { rows: [] },
    );
    const movement = await new InventoryStockService(database(fake)).recordManualMovement({
      ...scope, businessUnitId: '22222222-2222-4222-8222-222222222222', productId: item.productId,
      type: 'entrada', quantity: 2, actorId: 'user-id', idempotencyKey: 'unit-entry',
    });

    expect(movement).toMatchObject({
      businessUnitId: '22222222-2222-4222-8222-222222222222', previousStock: 4, resultingStock: 6,
    });
    expect(fake.executions).toBe(8);
  });

  it('rejects manual service movements, negative stock and missing database configuration', async () => {
    await expect(new InventoryStockService().recordManualMovement({ ...scope, productId: item.productId, type: 'entrada', quantity: 1, actorId: 'user-id', idempotencyKey: 'x' })).rejects.toThrow('INVENTORY_DATABASE_REQUIRED');
    await expect(new InventoryStockService().listMovements(scope)).rejects.toThrow('INVENTORY_DATABASE_REQUIRED');
    const service = new FakeDatabaseClient(); service.responses.push({ rows: [] }, { rows: [] }, { rows: [{ ...product, data: { ...product.data, catalogType: 'service' } }] });
    await expect(new InventoryStockService(database(service)).recordManualMovement({ ...scope, productId: item.productId, type: 'entrada', quantity: 1, actorId: 'user-id', idempotencyKey: 'service' })).rejects.toMatchObject({ code: 'INVENTORY_SERVICE_ITEM_UNSUPPORTED' });
    const negative = new FakeDatabaseClient(); negative.responses.push({ rows: [] }, { rows: [] }, { rows: [{ ...product, data: { ...product.data, stock: 1 } }] });
    await expect(new InventoryStockService(database(negative)).recordManualMovement({ ...scope, productId: item.productId, type: 'saida', quantity: 2, actorId: 'user-id', idempotencyKey: 'negative' })).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
  });
});

describe('inventory catalog calculations', () => {
  it('expands kits, consolidates components and enforces catalog identity', () => {
    const kit = { id: 'kit-id', data: { name: 'Kit', catalogType: 'product', retailKind: 'kit', price: 30, stock: 1, kitItems: [{ productId: item.productId, quantity: 2 }] } };
    const products = new Map([[kit.id, kit], [product.id, product]]);
    expect(expandInventoryStockItems(products, [{ productId: kit.id, name: 'Kit', unitPrice: 30, quantity: 2 }])).toEqual([{ ...item, quantity: 4 }]);
    expect(() => expandInventoryStockItems(products, [{ productId: kit.id, name: 'Kit', unitPrice: 31, quantity: 1 }])).toThrow('price changed');
    expect(() => expandInventoryStockItems(new Map([[kit.id, { ...kit, data: { ...kit.data, kitItems: [] } }]]), [{ productId: kit.id, name: 'Kit', unitPrice: 30, quantity: 1 }])).toThrow('has no components');
  });

  it('uses active promotional prices and detects minimum stock crossings', () => {
    const active = { price: 10, promotion: { status: 'ativa', price: 8, startsAt: '2026-07-01T00:00:00.000Z', endsAt: '2026-08-01T00:00:00.000Z' } };
    expect(effectiveCatalogPrice(active, new Date('2026-07-15T00:00:00.000Z'))).toBe(8);
    expect(effectiveCatalogPrice(active, new Date('2026-08-15T00:00:00.000Z'))).toBe(10);
    expect(crossesMinimumStock(10, 5, 5)).toBe(true);
    expect(crossesMinimumStock(5, 4, 5)).toBe(false);
  });
});
