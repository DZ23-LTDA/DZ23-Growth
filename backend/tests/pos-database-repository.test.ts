import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import { PosRepository } from '../api/src/pos/pos.repository.js';
import { InventoryStockService } from '../api/src/inventory/index.js';
import { PosFinanceLedgerService } from '../api/src/finance/index.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { PosCatalogPort } from '../api/src/pos/pos-catalog.port.js';

type Kind = 'read' | 'write';

class Query implements PromiseLike<unknown[]> {
  constructor(private readonly fake: FakeClient, private readonly kind: Kind) {}
  from() { return this; }
  where() { return this; }
  limit() { return this; }
  orderBy() { return this; }
  returning() { return this; }
  onConflictDoNothing() { return this; }
  values(value: unknown) { this.fake.values.push(value); return this; }
  set(value: unknown) { this.fake.values.push(value); return this; }
  execute() { return Promise.resolve(this.fake.next(this.kind)); }
  then<TResult1 = unknown[], TResult2 = never>(
    fulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
    rejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.execute().then(fulfilled, rejected);
  }
}

class FakeClient {
  readonly reads: unknown[][] = [];
  readonly writes: unknown[][] = [];
  readonly values: unknown[] = [];
  readonly rawResults: Array<{ rows: Array<Record<string, unknown>> }> = [];
  /** F2-FIX13: SQL cru executado na transação (texto e parâmetros). */
  readonly executed: Array<{ sql: string; params: unknown[] }> = [];
  select() { return new Query(this, 'read'); }
  insert() { return new Query(this, 'write'); }
  update() { return new Query(this, 'write'); }
  execute(query?: Parameters<PgDialect['sqlToQuery']>[0]) {
    if (query) {
      const compiled = new PgDialect().sqlToQuery(query);
      this.executed.push({ sql: compiled.sql, params: compiled.params });
    }
    return Promise.resolve(this.rawResults.shift() ?? { rows: [] });
  }
  next(kind: Kind) { return (kind === 'read' ? this.reads : this.writes).shift() ?? []; }
}

function repository(fake: FakeClient) {
  const database = {
    getClient: () => fake,
    withTenantScope: <T>(_scope: unknown, handler: (client: FakeClient) => Promise<T>) => handler(fake),
    transactions: () => ({
      run: <T>(handler: (input: { client: FakeClient }) => Promise<T>) => handler({ client: fake }),
    }),
  } as unknown as DatabaseService;
  // F2-F1: o PDV confere os itens no catálogo novo; aqui um catálogo que conhece o produto do teste.
  const catalog: PosCatalogPort<unknown> = {
    getSellable: async (_scope, productId) => productId === 'product-id'
      ? { id: productId, itemId: productId, name: 'Produto', unitPriceCents: 5000, isService: false }
      : null,
  };
  return new PosRepository(database, catalog);
}

const now = new Date('2026-07-30T10:00:00.000Z');
const scope = { tenantId: 'tenant-id', companyId: 'company-id' };
const openRegister = {
  id: 'register-id', ...scope, operator: 'Operador', status: 'aberto', initialAmount: '100.00',
  expectedAmount: null, informedAmount: null, difference: null, notes: null, openedAt: now,
  closedAt: null, createdBy: 'actor-id', updatedBy: 'actor-id', createdAt: now, updatedAt: now,
  deletedAt: null,
};
const closedRegister = {
  ...openRegister, status: 'fechado', expectedAmount: '150.00', informedAmount: '150.00',
  difference: '0.00', notes: 'Conferido', closedAt: now,
};
const saleRow = {
  id: 'sale-id', ...scope, registerId: openRegister.id, clientId: 'client-id', vendor: 'Vendedor',
  observations: 'Observação', discount: '5.00', subtotal: '105.00', total: '100.00', status: 'concluida',
  cancelReason: null, canceledAt: null, canceledBy: null, synced: true, createdBy: 'actor-id',
  updatedBy: 'actor-id', createdAt: now, updatedAt: now, deletedAt: null,
};
const itemRow = {
  id: 'item-id', ...scope, saleId: saleRow.id, productId: 'product-id', name: 'Produto',
  unitPrice: '50.00', quantity: '2.000', discount: '0.00', createdAt: now,
};
const paymentRow = {
  id: 'payment-id', ...scope, saleId: saleRow.id, method: 'dinheiro', amount: '100.00',
  installments: null, createdAt: now,
};
const manualMovement = {
  id: 'movement-id', ...scope, registerId: openRegister.id, saleId: null, type: 'sangria', amount: '20.00',
  reason: 'Troco', operator: 'Operador', createdBy: 'actor-id', createdAt: now, deletedAt: null,
};

describe('PosRepository database contract', () => {
  it('reads, opens and rejects a second open register', async () => {
    const fake = new FakeClient();
    const client = repository(fake);
    fake.reads.push([openRegister], []);
    fake.writes.push([openRegister]);

    await expect(client.getCurrentRegister(scope)).resolves.toMatchObject({ id: openRegister.id, initialAmount: 100, status: 'aberto' });
    await expect(client.openRegister(scope, { operator: 'Operador', initialAmount: 100, actorId: 'actor-id' }))
      .resolves.toMatchObject({ id: openRegister.id, openedAt: now.toISOString() });
    expect(fake.values).toContainEqual(expect.objectContaining({ ...scope, operator: 'Operador', initialAmount: '100.00' }));

    const conflict = new FakeClient();
    conflict.reads.push([openRegister]);
    await expect(repository(conflict).openRegister(scope, { operator: 'Outro', initialAmount: 0, actorId: 'actor-id' }))
      .rejects.toMatchObject({ code: 'POS_REGISTER_ALREADY_OPEN', statusCode: 409 });
  });

  it('closes a balanced register and reopens a closed register', async () => {
    const closing = new FakeClient();
    closing.reads.push([openRegister], [], []);
    closing.writes.push([{ ...closedRegister, expectedAmount: '100.00', informedAmount: '100.00' }]);
    await expect(repository(closing).closeRegister(scope, {
      registerId: openRegister.id, informedAmount: 100, notes: 'Conferido', actorId: 'actor-id',
    })).resolves.toMatchObject({ status: 'fechado', expectedAmount: 100, informedAmount: 100, difference: 0 });
    expect(closing.values).toContainEqual(expect.objectContaining({ status: 'fechado', expectedAmount: '100.00' }));

    const reopening = new FakeClient();
    reopening.reads.push([closedRegister], []);
    reopening.writes.push([openRegister]);
    await expect(repository(reopening).reopenRegister(scope, { registerId: openRegister.id, actorId: 'actor-id' }))
      .resolves.toMatchObject({ id: openRegister.id, status: 'aberto' });
    expect(reopening.values).toContainEqual(expect.objectContaining({ status: 'aberto', closedAt: null }));
  });

  it('hydrates sales and exposes only manual cash movements', async () => {
    const fake = new FakeClient();
    const client = repository(fake);
    fake.reads.push([saleRow], [itemRow], [paymentRow], [manualMovement, { ...manualMovement, id: 'sale-movement', type: 'venda' }]);

    await expect(client.listSales(scope)).resolves.toEqual([expect.objectContaining({
      id: saleRow.id, total: 100,
      items: [{ productId: 'product-id', name: 'Produto', unitPrice: 50, quantity: 2 }],
      payments: [{ method: 'dinheiro', amount: 100 }],
    })]);
    await expect(client.listCashMovements(scope)).resolves.toEqual([expect.objectContaining({ id: manualMovement.id, type: 'sangria', amount: 20 })]);
  });

  it('creates a scoped cash movement only with an open register', async () => {
    const fake = new FakeClient();
    fake.reads.push([openRegister]);
    fake.writes.push([manualMovement]);
    await expect(repository(fake).createCashMovement(scope, {
      type: 'sangria', amount: 20, reason: 'Troco', operator: 'Operador', actorId: 'actor-id',
    })).resolves.toMatchObject({ id: manualMovement.id, type: 'sangria', amount: 20 });
    expect(fake.values).toContainEqual(expect.objectContaining({ ...scope, registerId: openRegister.id, amount: '20.00' }));

    const missing = new FakeClient();
    missing.reads.push([]);
    await expect(repository(missing).createCashMovement(scope, {
      type: 'suprimento', amount: 20, operator: 'Operador', actorId: 'actor-id',
    })).rejects.toMatchObject({ code: 'POS_REGISTER_REQUIRED', statusCode: 409 });
  });

  it('returns deduplicated low-stock products only from a valid inventory payload', async () => {
    const fake = new FakeClient();
    const client = repository(fake);
    fake.rawResults.push({ rows: [{ payload: { lowStockProductIds: ['a', 'a', 2, 'b'] } }] }, { rows: [{ payload: null }] });
    await expect(client.lowStockProductsForSale(scope, saleRow.id)).resolves.toEqual(['a', 'b']);
    await expect(client.lowStockProductsForSale(scope, saleRow.id)).resolves.toEqual([]);
  });

  it('finalizes a sale atomically with inventory, finance, cash and idempotency effects', async () => {
    const inventory = vi.spyOn(InventoryStockService.prototype, 'decrementForPosSale').mockResolvedValue({
      items: [{ productId: 'product-id', name: 'Produto', unitPrice: 50, quantity: 2 }],
      lowStockProductIds: ['product-id'],
    });
    const finance = vi.spyOn(PosFinanceLedgerService.prototype, 'recordSale').mockResolvedValue(undefined);
    const fake = new FakeClient();
    fake.reads.push([], [openRegister], [saleRow], [itemRow], [paymentRow]);
    fake.writes.push([{ id: 'idempotency-id', ...scope }], [], [], [], [manualMovement], [], [], []);
    const client = repository(fake);

    await expect(client.finalizeSale(scope, {
      idempotencyKey: 'idempotency-key', actorId: 'actor-id', clientId: 'client-id', vendor: 'Vendedor',
      observations: 'Observação', discount: 5, subtotal: 105, total: 100,
      items: [{ productId: 'product-id', name: 'Produto', unitPrice: 50, quantity: 2 }],
      payments: [{ method: 'dinheiro', amount: 100 }],
    })).resolves.toMatchObject({ id: saleRow.id, total: 100, status: 'concluida' });
    expect(inventory).toHaveBeenCalledWith(expect.objectContaining({ ...scope, items: expect.any(Array) }));
    expect(finance).toHaveBeenCalledWith(expect.objectContaining({ ...scope, total: 100 }));
    // F2-FIX13: a pendência da venda para Vendas (espelho + comissão) nasce na MESMA transação.
    const pending = fake.executed.find((query) => query.sql.includes('INSERT INTO public.pos_sale_sales_sync'));
    expect(pending?.params).toEqual(expect.arrayContaining([scope.tenantId, scope.companyId, 'espelhar', 'actor-id']));
    expect(fake.values).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...scope, idempotencyKey: 'idempotency-key' }),
      expect.objectContaining({ ...scope, status: 'concluida', total: '100.00' }),
      expect.arrayContaining([expect.objectContaining({ integration: 'inventory', status: 'processed' })]),
      expect.objectContaining({ saleId: expect.any(String) }),
    ]));
    inventory.mockRestore();
    finance.mockRestore();
  });

  it('F2-F1: produto fora do catálogo → 422 POS_PRODUCT_NOT_FOUND antes de qualquer gravação', async () => {
    const fake = new FakeClient();
    fake.reads.push([], [openRegister]);
    await expect(repository(fake).finalizeSale(scope, {
      idempotencyKey: 'idempotency-key-2', actorId: 'actor-id', discount: 0, subtotal: 10, total: 10,
      items: [{ productId: 'sumiu', name: 'Sumiu', unitPrice: 10, quantity: 1 }],
      payments: [{ method: 'dinheiro', amount: 10 }],
    })).rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND', statusCode: 422 });
    expect(fake.values).toEqual([]);
  });

  it('cancels a completed sale with immutable inventory and finance reversals', async () => {
    const inventory = vi.spyOn(InventoryStockService.prototype, 'reversePosSale').mockResolvedValue(undefined);
    const finance = vi.spyOn(PosFinanceLedgerService.prototype, 'reverseSale').mockResolvedValue(undefined);
    const canceledRow = {
      ...saleRow, status: 'cancelada', cancelReason: 'Lançamento incorreto', canceledAt: now,
      canceledBy: 'Operador', updatedAt: now,
    };
    const inventorySnapshot = {
      payload: { items: [{ productId: 'product-id', name: 'Produto', unitPrice: 50, quantity: 2 }] },
    };
    const fake = new FakeClient();
    fake.reads.push(
      [saleRow], [itemRow], [paymentRow],
      [inventorySnapshot],
      [canceledRow], [itemRow], [paymentRow],
    );
    fake.writes.push([canceledRow], [{ ...manualMovement, type: 'cancelamento', amount: '100.00' }], []);

    await expect(repository(fake).cancelSale(scope, {
      id: saleRow.id, reason: 'Lançamento incorreto', operator: 'Operador', actorId: 'actor-id',
    })).resolves.toMatchObject({ id: saleRow.id, status: 'cancelada', cancelReason: 'Lançamento incorreto' });
    expect(inventory).toHaveBeenCalledWith(expect.objectContaining({
      ...scope, saleId: saleRow.id, items: [{ productId: 'product-id', name: 'Produto', unitPrice: 50, quantity: 2 }],
    }));
    expect(finance).toHaveBeenCalledWith(expect.objectContaining({ ...scope, saleId: saleRow.id, total: 100 }));
    // F2-FIX13: a pendência do cancelamento do espelho em Vendas nasce na MESMA transação.
    const pending = fake.executed.find((query) => query.sql.includes('INSERT INTO public.pos_sale_sales_sync'));
    expect(pending?.params).toEqual(expect.arrayContaining([scope.tenantId, scope.companyId, saleRow.id, 'cancelar']));
    expect(fake.values).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'cancelada', cancelReason: 'Lançamento incorreto' }),
      expect.arrayContaining([
        expect.objectContaining({ integration: 'inventory_reversal', status: 'processed' }),
        expect.objectContaining({ integration: 'finance_reversal', status: 'processed' }),
      ]),
    ]));
    inventory.mockRestore();
    finance.mockRestore();
  });

  it('keeps idempotent terminal states and rejects conflicting register transitions', async () => {
    const alreadyCanceled = { ...saleRow, status: 'cancelada', cancelReason: 'Anterior', canceledAt: now, canceledBy: 'Operador' };
    const canceled = new FakeClient(); canceled.reads.push([alreadyCanceled], [itemRow], [paymentRow]);
    await expect(repository(canceled).cancelSale(scope, {
      id: saleRow.id, reason: 'Repetição', operator: 'Operador', actorId: 'actor-id',
    })).resolves.toMatchObject({ status: 'cancelada', cancelReason: 'Anterior' });
    expect(canceled.writes).toHaveLength(0);

    const sameOpen = new FakeClient(); sameOpen.reads.push([openRegister]);
    await expect(repository(sameOpen).reopenRegister(scope, { registerId: openRegister.id, actorId: 'actor-id' }))
      .resolves.toMatchObject({ id: openRegister.id, status: 'aberto' });

    const otherOpen = new FakeClient(); otherOpen.reads.push([closedRegister], [openRegister]);
    await expect(repository(otherOpen).reopenRegister(scope, { registerId: closedRegister.id, actorId: 'actor-id' }))
      .rejects.toMatchObject({ code: 'POS_REGISTER_ALREADY_OPEN', statusCode: 409 });

    const alreadyClosed = new FakeClient(); alreadyClosed.reads.push([closedRegister]);
    await expect(repository(alreadyClosed).closeRegister(scope, {
      registerId: closedRegister.id, informedAmount: 150, actorId: 'actor-id',
    })).rejects.toMatchObject({ code: 'POS_REGISTER_NOT_OPEN', statusCode: 409 });
  });

  it('summarizes integration outbox state without claiming that legacy effects were processed', async () => {
    const fake = new FakeClient();
    fake.reads.push([
      { ...scope, id: 'outbox-1', saleId: saleRow.id, integration: 'inventory', effectKey: 'effect-1', status: 'processed', payload: {}, createdAt: now, processedAt: now },
      { ...scope, id: 'outbox-2', saleId: saleRow.id, integration: 'finance', effectKey: 'effect-2', status: 'failed', payload: {}, createdAt: now, processedAt: null },
      { ...scope, id: 'outbox-3', saleId: saleRow.id, integration: 'unknown', effectKey: 'effect-3', status: 'pending', payload: {}, createdAt: now, processedAt: null },
    ]);
    await expect(repository(fake).getIntegrationOutboxStatus(scope)).resolves.toMatchObject({
      mode: 'diagnostic_only', canProcess: false, pendingCount: 1, processedCount: 1, failedCount: 1,
      totalCount: 3, unknownIntegrations: [{ integration: 'unknown', count: 1 }],
    });
  });

  it('fails closed for missing registers, sales and mandatory write results', async () => {
    const registerMissing = new FakeClient(); registerMissing.reads.push([]);
    await expect(repository(registerMissing).closeRegister(scope, { registerId: 'missing', informedAmount: 0, actorId: 'actor-id' }))
      .rejects.toMatchObject({ code: 'POS_REGISTER_NOT_FOUND', statusCode: 404 });

    const saleMissing = new FakeClient(); saleMissing.reads.push([]);
    await expect(repository(saleMissing).cancelSale(scope, { id: 'missing', reason: 'Erro', operator: 'Operador', actorId: 'actor-id' }))
      .rejects.toMatchObject({ code: 'POS_SALE_NOT_FOUND', statusCode: 404 });

    const writeMissing = new FakeClient(); writeMissing.reads.push([]); writeMissing.writes.push([]);
    await expect(repository(writeMissing).openRegister(scope, { operator: 'Operador', initialAmount: 0, actorId: 'actor-id' }))
      .rejects.toMatchObject({ code: 'POS_WRITE_FAILED', statusCode: 500 });
  });
});
