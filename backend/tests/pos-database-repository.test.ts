import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import { PosRepository } from '../api/src/pos/pos.repository.js';
import { InventoryStockService } from '../api/src/inventory/index.js';
import { PosFinanceLedgerService } from '../api/src/finance/index.js';
import { PostgresShiftRepository, ShiftError, ShiftService, inMemoryShiftBackend } from '../api/src/pos/shifts/index.js';
import type { DatabaseService, DatabaseTransaction } from '../api/src/database/index.js';
import type { PosCatalogPort } from '../api/src/pos/pos-catalog.port.js';

type Kind = 'read' | 'write';

class Query implements PromiseLike<unknown[]> {
  constructor(private readonly fake: FakeClient, private readonly kind: Kind) {}
  from() { return this; }
  where() { return this; }
  limit() { return this; }
  /** F5-D2: a venda antiga trava o turno escolhido (`SELECT … FOR SHARE`). */
  for() { return this; }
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

/**
 * F5-D2: abrir, fechar, reabrir e sangria/suprimento delegam ao serviço do turno (`ShiftService`). Aqui ele roda em
 * memória (mesmas recusas do banco); a prova no Postgres está em f5-pdv-turno-concorrencia.integration.test.ts.
 */
function repository(fake: FakeClient, shifts?: ShiftService<unknown>) {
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
  return new PosRepository(database, catalog, shifts ?? new ShiftService(inMemoryShiftBackend()));
}

/** Turno em memória para os testes do caminho antigo (sem unidade: "Caixa 1" da empresa). */
function shiftMemory() {
  const backend = inMemoryShiftBackend({ now: () => now });
  return { backend, memory: backend.memory, shifts: new ShiftService(backend, { now: () => now }) };
}

const now = new Date('2026-07-30T10:00:00.000Z');
const scope = { tenantId: 'tenant-id', companyId: 'company-id' };
const openRegister = {
  id: 'register-id', ...scope, operator: 'Operador', status: 'aberto', initialAmount: '100.00',
  expectedAmount: null, informedAmount: null, difference: null, notes: null, openedAt: now,
  closedAt: null, createdBy: 'actor-id', updatedBy: 'actor-id', createdAt: now, updatedAt: now,
  deletedAt: null,
};
const saleRow = {
  id: 'sale-id', ...scope, registerId: openRegister.id, clientId: 'client-id', vendor: 'Vendedor',
  observations: 'Observação', discount: '5.00', subtotal: '105.00', total: '100.00', changeCents: 0, status: 'concluida',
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
    const { shifts, memory } = shiftMemory();
    const client = repository(fake, shifts);
    fake.reads.push([openRegister]);

    await expect(client.getCurrentRegister(scope)).resolves.toMatchObject({ id: openRegister.id, initialAmount: 100, status: 'aberto' });
    const opened = await client.openRegister(scope, { operator: 'Operador', initialAmount: 100, actorId: 'actor-id' });
    expect(opened).toMatchObject({ operator: 'Operador', initialAmount: 100, status: 'aberto', openedAt: now.toISOString() });
    // F5-D2: gravado em centavos no turno do "Caixa 1" (o serviço do turno), com o evento `aberto`.
    expect(memory.rawShift(opened.id)).toMatchObject({ ...scope, operator: 'Operador', initialAmountCents: 10000, createdBy: 'actor-id' });
    expect(memory.rawEvents().map((event) => event.eventType)).toEqual(['aberto']);

    await expect(client.openRegister(scope, { operator: 'Outro', initialAmount: 0, actorId: 'actor-id' }))
      .rejects.toMatchObject({ code: 'POS_REGISTER_ALREADY_OPEN', statusCode: 409 });
  });

  it('closes a balanced register and reopens a closed register', async () => {
    const { shifts, memory } = shiftMemory();
    const client = repository(new FakeClient(), shifts);
    const opened = await client.openRegister(scope, { operator: 'Operador', initialAmount: 100, actorId: 'actor-id' });
    await expect(client.closeRegister(scope, {
      registerId: opened.id, informedAmount: 100, notes: 'Conferido', actorId: 'actor-id',
    })).resolves.toMatchObject({ status: 'fechado', expectedAmount: 100, informedAmount: 100, difference: 0 });
    expect(memory.rawShift(opened.id)).toMatchObject({ status: 'fechado', expectedAmountCents: 10000, informedAmountCents: 10000, differenceCents: 0, notes: 'Conferido' });

    await expect(client.reopenRegister(scope, { registerId: opened.id, actorId: 'actor-id' }))
      .resolves.toMatchObject({ id: opened.id, status: 'aberto' });
    expect(memory.rawShift(opened.id)).toMatchObject({ status: 'aberto', closedAt: null, expectedAmountCents: null });
    // F5-D2 (ADR-0008 §2.4): o fechamento anterior não é apagado — continua no histórico numerado.
    expect(memory.rawLines()).toEqual([expect.objectContaining({ closingSeq: 1, method: 'dinheiro', expectedCents: 10000, informedCents: 10000 })]);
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
    const { shifts, memory } = shiftMemory();
    const fake = new FakeClient();
    const client = repository(fake, shifts);
    const opened = await client.openRegister(scope, { operator: 'Operador', initialAmount: 100, actorId: 'actor-id' });
    // O turno aberto do "Caixa 1" é lido fora (leitura curta) e conferido de novo sob a trava pelo serviço.
    fake.reads.push([{ ...openRegister, id: opened.id }]);
    await expect(client.createCashMovement(scope, {
      type: 'sangria', amount: 20, reason: 'Troco', operator: 'Operador', actorId: 'actor-id',
    })).resolves.toMatchObject({ registerId: opened.id, type: 'sangria', amount: 20, reason: 'Troco' });
    expect(memory.rawMovements()).toEqual([expect.objectContaining({ shiftId: opened.id, type: 'sangria', amountCents: 2000, reason: 'Troco' })]);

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
    // F5-D2: depois de escolher o turno, a venda o trava (FOR SHARE) e reconfere — uma leitura a mais.
    fake.reads.push([], [openRegister], [openRegister], [saleRow], [itemRow], [paymentRow]);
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
    fake.reads.push([], [openRegister], [openRegister]);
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
    // F5-D2: o dinheiro devolvido (R$ 100,00) sai do turno ATUAL do terminal da venda (serviço do turno, em memória).
    const { shifts, memory } = shiftMemory();
    const current = await repository(new FakeClient(), shifts).openRegister(scope, { operator: 'Operador', initialAmount: 150, actorId: 'actor-id' });
    const sale = { ...saleRow, registerId: current.id };
    const fake = new FakeClient();
    fake.reads.push(
      [sale], [itemRow], [paymentRow],
      [inventorySnapshot],
      [{ ...canceledRow, registerId: current.id }], [itemRow], [paymentRow],
    );
    fake.writes.push([{ ...canceledRow, registerId: current.id }], []);

    await expect(repository(fake, shifts).cancelSale(scope, {
      id: saleRow.id, reason: 'Lançamento incorreto', operator: 'Operador', actorId: 'actor-id',
    })).resolves.toMatchObject({ id: saleRow.id, status: 'cancelada', cancelReason: 'Lançamento incorreto' });
    expect(memory.rawMovements()).toEqual([expect.objectContaining({ shiftId: current.id, type: 'cancelamento', amountCents: 10000, reason: 'Lançamento incorreto' })]);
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

    const { shifts } = shiftMemory();
    const client = repository(new FakeClient(), shifts);
    const first = await client.openRegister(scope, { operator: 'Operador', initialAmount: 100, actorId: 'actor-id' });
    await expect(client.reopenRegister(scope, { registerId: first.id, actorId: 'actor-id' }))
      .resolves.toMatchObject({ id: first.id, status: 'aberto' });

    await client.closeRegister(scope, { registerId: first.id, informedAmount: 100, actorId: 'actor-id' });
    await expect(client.closeRegister(scope, {
      registerId: first.id, informedAmount: 150, actorId: 'actor-id',
    })).rejects.toMatchObject({ code: 'POS_REGISTER_NOT_OPEN', statusCode: 409 });

    // F5-D2 (ADR-0008 §2.2): com outro turno aberto no MESMO terminal, o anterior não reabre (já não é o último → 409).
    await client.openRegister(scope, { operator: 'Outro', initialAmount: 0, actorId: 'actor-id' });
    await expect(client.reopenRegister(scope, { registerId: first.id, actorId: 'actor-id' }))
      .rejects.toMatchObject({ code: 'POS_SHIFT_REOPEN_NOT_LATEST', statusCode: 409 });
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

    // F5-D2 / FIX-F5-O2 (item 6): a gravação do turno que não volta na releitura (Postgres: INSERT sem linha visível) é um
    // erro de DOMÍNIO em português — o erro vem do repositório REAL (não de um mock que devolve o que o teste espera).
    const invisible = { execute: async () => ({ rows: [] }) } as unknown as DatabaseTransaction;
    const postgres = new PostgresShiftRepository();
    const written = await postgres.insertShift(invisible, scope, { businessUnitId: null, terminalId: 'terminal-id', operator: 'Operador', initialAmountCents: 0, actorId: 'actor-id' })
      .then(() => null, (error: unknown) => error);
    const expected = {
      code: 'POS_SHIFT_WRITE_FAILED', statusCode: 500,
      message: 'Não foi possível confirmar a gravação no caixa (o registro não voltou na releitura). Nada foi gravado: atualize a tela e tente de novo.',
    };
    expect(written).toBeInstanceOf(ShiftError);
    expect(written).toMatchObject({ ...expected, details: { step: 'turno' } });
    for (const [step, attempt] of [
      ['movimento', () => postgres.insertCashMovement(invisible, scope, { shiftId: 'shift-id', businessUnitId: null, type: 'sangria', amountCents: 100, reason: 'Troco', operator: 'Operador', actorId: 'actor-id' })],
      ['evento', () => postgres.insertEvent(invisible, scope, { registerId: 'shift-id', eventType: 'aberto', createdBy: 'actor-id' })],
    ] as const) {
      await expect(attempt(), step).rejects.toMatchObject({ ...expected, details: { step } });
    }
    // Abrir pelo caminho antigo com essa falha: o MESMO erro de domínio sobe (nada traduzido para outro código) e nada fica aberto.
    const { backend, memory } = shiftMemory();
    vi.spyOn(memory, 'insertShift').mockRejectedValueOnce(written);
    await expect(repository(new FakeClient(), new ShiftService(backend)).openRegister(scope, { operator: 'Operador', initialAmount: 0, actorId: 'actor-id' }))
      .rejects.toMatchObject(expected);
    expect(memory.rawEvents()).toEqual([]);
  });

  it('FIX-F5-O2 (item 6): cancelar — o UPDATE da venda travada não devolve linha → 409 de domínio (antes devolvia a venda em silêncio, com o estorno lançado)', async () => {
    const inventory = vi.spyOn(InventoryStockService.prototype, 'reversePosSale').mockResolvedValue(undefined);
    const finance = vi.spyOn(PosFinanceLedgerService.prototype, 'reverseSale').mockResolvedValue(undefined);
    const { shifts } = shiftMemory();
    const current = await repository(new FakeClient(), shifts).openRegister(scope, { operator: 'Operador', initialAmount: 150, actorId: 'actor-id' });
    const sale = { ...saleRow, registerId: current.id };
    const canceledElsewhere = { ...sale, status: 'cancelada', cancelReason: 'Outra pessoa', canceledAt: now, canceledBy: 'Outro' };
    const fake = new FakeClient();
    // Venda travada e lida como concluída; o UPDATE não devolve linha; a releitura a vê cancelada.
    fake.reads.push([sale], [itemRow], [paymentRow], [canceledElsewhere], [itemRow], [paymentRow]);
    fake.writes.push([]);
    await expect(repository(fake, shifts).cancelSale(scope, { id: saleRow.id, reason: 'Lançamento incorreto', operator: 'Operador', actorId: 'actor-id' }))
      .rejects.toMatchObject({ code: 'POS_SALE_CANCEL_CONFLICT', statusCode: 409, message: 'A venda mudou enquanto era cancelada. Atualize a tela e tente de novo.' });
    expect(inventory).not.toHaveBeenCalled();
    expect(finance).not.toHaveBeenCalled();
    inventory.mockRestore();
    finance.mockRestore();
  });
});
