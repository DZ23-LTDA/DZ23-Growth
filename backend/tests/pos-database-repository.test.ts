import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import { PosRepository } from '../api/src/pos/pos.repository.js';
import { SaleV2Service } from '../api/src/pos/sales-v2/index.js';
import { PostgresShiftRepository, ShiftError, ShiftService, inMemoryShiftBackend } from '../api/src/pos/shifts/index.js';
import { PRODUTO, fakeSaleV2Backend, shiftId as fakeShiftId, terminalId as fakeTerminalId } from './helpers/pos-sale-v2-fake.js';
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
function repository(fake: FakeClient, shifts?: ShiftService<unknown>, salesV2?: SaleV2Service<unknown>) {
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
  return new PosRepository(database, catalog, shifts ?? new ShiftService(inMemoryShiftBackend()), salesV2);
}

/**
 * F5-D3: vender, cancelar e listar do caminho antigo delegam à venda v2 (`SaleV2Service`). Aqui ela roda sobre o backend de teste
 * que REGISTRA a ordem das chamadas (helpers/pos-sale-v2-fake.ts); a prova no Postgres está em f5-pdv-venda.integration.test.ts
 * e em f5-pdv-turno-concorrencia.integration.test.ts. O turno aberto do "Caixa 1" é lido fora (leitura curta, cliente falso).
 */
function legacySales(options: Parameters<typeof fakeSaleV2Backend>[0] = {}) {
  const env = fakeSaleV2Backend({ shiftOwner: 'actor-id', ...options });
  const fake = new FakeClient();
  const client = repository(fake, undefined, new SaleV2Service(env.backend));
  const openCaixa1 = () => fake.reads.push([{ ...openRegister, id: fakeShiftId, terminalId: fakeTerminalId }]);
  return { ...env, fake, client, openCaixa1 };
}

const legacySaleInput = {
  idempotencyKey: 'idempotency-key-legado', actorId: 'actor-id', clientId: 'client-id', vendor: 'Vendedor', observations: 'Observação', discount: 0, subtotal: 50, total: 50,
  items: [{ productId: PRODUTO, name: 'Produto', unitPrice: 33.33, quantity: 1.5 }], payments: [{ method: 'dinheiro' as const, amount: 50 }],
};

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
    // F5-D3: a lista de vendas vem da venda v2 (centavos e milésimos) e volta no formato antigo (reais em número).
    const sales = legacySales();
    sales.openCaixa1();
    const sold = await sales.client.finalizeSale(scope, legacySaleInput);
    await expect(sales.client.listSales(scope)).resolves.toEqual([expect.objectContaining({
      id: sold.id, total: 50, subtotal: 50, discount: 0,
      items: [{ productId: PRODUTO, name: 'Caneta SINTETICO', unitPrice: 33.33, quantity: 1.5 }],
      payments: [{ method: 'dinheiro', amount: 50 }],
    })]);
    expect(sales.log).toContain('list:todos');

    const fake = new FakeClient();
    const client = repository(fake);
    fake.reads.push([manualMovement, { ...manualMovement, id: 'sale-movement', type: 'venda' }]);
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
    // F5-D3: a rota antiga vende pelo núcleo da venda v2, na ordem da ADR-0008 §2.3 (turno por ÚLTIMO), numa transação só.
    const sales = legacySales();
    sales.openCaixa1();
    await expect(sales.client.finalizeSale(scope, legacySaleInput)).resolves.toMatchObject({ total: 50, subtotal: 50, status: 'concluida', registerId: fakeShiftId });
    const order = ['claim', 'postStock:pos_sale', 'shift:share', 'insertSale', 'insertCashSale', 'finance:dinheiro=50', 'outbox:inventory,finance', 'salesSync:espelhar', 'finishClaim', 'commit'];
    const positions = order.map((step) => sales.log.findIndex((entry, index) => entry.startsWith(step) && index >= sales.log.indexOf('claim')));
    expect(positions.every((position) => position >= 0), JSON.stringify(sales.log)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // A chave do cliente (rota antiga) é a chave da reivindicação; a impressão digital é a da rota antiga.
    // FIX-F5-O4b (B4): o dublê guarda a chave por unidade|chave, como o índice único do banco (aqui, o caixa da empresa).
    expect([...sales.claims.keys()]).toEqual(['|idempotency-key-legado']);
    expect([...sales.claims.values()][0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/u);
    // Razão: a baixa vai pela porta (pos_sale, 1,500), sem valor (o razão calcula pelo custo médio).
    expect(sales.requests[0]).toEqual([expect.objectContaining({ kind: 'pos_sale', productId: PRODUTO, qtyMilli: 1500 })]);
    expect(sales.requests[0]![0]!.valueCents).toBeUndefined();
    // Repetir com o mesmo corpo devolve a venda; com outro corpo → 409 (ADR-0008 H9: antes devolvia a venda antiga calada).
    sales.openCaixa1();
    await expect(sales.client.finalizeSale(scope, legacySaleInput)).resolves.toMatchObject({ total: 50 });
    sales.openCaixa1();
    await expect(sales.client.finalizeSale(scope, { ...legacySaleInput, payments: [{ method: 'pix', amount: 50 }] })).rejects.toMatchObject({ code: 'POS_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(sales.log.filter((entry) => entry.startsWith('postStock'))).toHaveLength(1);
    // R-F5-14: pagamento diferente do total (sem troco no caminho antigo) → o código publicado, nada gravado.
    sales.openCaixa1();
    await expect(sales.client.finalizeSale(scope, { ...legacySaleInput, idempotencyKey: 'idempotency-key-a-mais', payments: [{ method: 'dinheiro', amount: 60 }] }))
      .rejects.toMatchObject({ code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409 });
    expect(sales.claims.size).toBe(1);
    expect(sales.claims.has('|idempotency-key-a-mais')).toBe(false);
  });

  it('junção O4 (comportamento publicado da F2): repetir pela chave com o caixa JÁ FECHADO devolve a venda gravada; outro corpo → 409; chave nova sem caixa → POS_REGISTER_REQUIRED', async () => {
    const sales = legacySales();
    sales.openCaixa1();
    const first = await sales.client.finalizeSale(scope, legacySaleInput);
    const writes = sales.log.length;
    // Sem caixa aberto (o turno fechou depois da 1ª tentativa): a repetição volta com a MESMA venda, sem gravar nada.
    await expect(sales.client.finalizeSale(scope, legacySaleInput)).resolves.toEqual(first);
    expect(sales.log.slice(writes).filter((entry) => !entry.startsWith('commit') && !entry.startsWith('findClaim') && !entry.startsWith('sale:'))).toEqual([]);
    // Mesma chave com outro conteúdo continua 409, também sem caixa.
    await expect(sales.client.finalizeSale(scope, { ...legacySaleInput, payments: [{ method: 'pix', amount: 50 }] }))
      .rejects.toMatchObject({ code: 'POS_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    // Chave nova sem caixa aberto: o código publicado de sempre.
    await expect(sales.client.finalizeSale(scope, { ...legacySaleInput, idempotencyKey: 'idempotency-key-sem-caixa' }))
      .rejects.toMatchObject({ code: 'POS_REGISTER_REQUIRED', statusCode: 409 });
    expect(sales.log.filter((entry) => entry.startsWith('postStock'))).toHaveLength(1);
    expect(sales.log.filter((entry) => entry.startsWith('insertSale'))).toHaveLength(1);
  });

  it('FIX-F5-O4 B1: repetir pela chave SEM unidade no corpo, com o caixa da unidade já fechado, devolve a venda (só quem vê a unidade)', async () => {
    const UNIT = 'aaaaaaaa-0000-4000-8000-00000000000a';
    const sales = legacySales({ shiftUnit: UNIT });
    const unitScope = { ...scope, businessUnitIds: [UNIT] };
    sales.openCaixa1();
    const first = await sales.client.finalizeSale(unitScope, legacySaleInput);
    expect([...sales.claims.values()][0]).toMatchObject({ businessUnitId: UNIT });
    // FIX-F5-O4b (B5): o caixa da unidade FECHA de verdade (o turno do dublê vai a `fechado`; a leitura do caixa aberto não o
    // acha mais). A repetição volta com a MESMA venda, sem gravar nada.
    sales.closeShift();
    expect(await sales.backend.repository.shift(undefined, unitScope, fakeShiftId, 'none')).toMatchObject({ status: 'fechado' });
    await expect(sales.client.finalizeSale(unitScope, legacySaleInput)).resolves.toEqual(first);
    // Prova de que o caixa está fechado mesmo: uma venda NOVA no turno fechado (a leitura antiga ainda o devolvendo) é recusada
    // sob a trava do turno.
    sales.openCaixa1();
    await expect(sales.client.finalizeSale(unitScope, { ...legacySaleInput, idempotencyKey: 'idempotency-key-turno-fechado' }))
      .rejects.toMatchObject({ code: 'POS_SHIFT_CLOSED', statusCode: 409 });
    // Mesma chave com outro conteúdo: 409, também sem caixa.
    await expect(sales.client.finalizeSale(unitScope, { ...legacySaleInput, payments: [{ method: 'pix', amount: 50 }] }))
      .rejects.toMatchObject({ code: 'POS_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    // Quem não vê a unidade não acha a venda pela chave (a visibilidade continua): segue o caminho normal (sem caixa).
    await expect(sales.client.finalizeSale(scope, legacySaleInput)).rejects.toMatchObject({ code: 'POS_REGISTER_REQUIRED', statusCode: 409 });
    expect(sales.log.filter((entry) => entry.startsWith('insertSale'))).toHaveLength(1);
  });

  it('FIX-F5-O4 B1: unidade no corpo com o caixa da EMPRESA — a repetição acha a chave na empresa (reserva) depois do caixa fechado', async () => {
    const UNIT = 'aaaaaaaa-0000-4000-8000-00000000000b';
    const sales = legacySales();
    const unitScope = { ...scope, businessUnitIds: [UNIT] };
    const withUnit = { ...legacySaleInput, idempotencyKey: 'idempotency-key-corpo-unidade', businessUnitId: UNIT };
    // Sem caixa aberto da unidade: o da empresa (o mais recente do alcance) é a reserva; a chave fica na empresa.
    sales.fake.reads.push([], [{ ...openRegister, id: fakeShiftId, terminalId: fakeTerminalId }]);
    const first = await sales.client.finalizeSale(unitScope, withUnit);
    expect([...sales.claims.values()][0]).toMatchObject({ businessUnitId: null });
    await expect(sales.client.finalizeSale(unitScope, withUnit)).resolves.toEqual(first);
    expect(sales.log.filter((entry) => entry.startsWith('insertSale'))).toHaveLength(1);
  });

  it('F2-F1: produto fora do catálogo → 422 POS_PRODUCT_NOT_FOUND antes de qualquer gravação', async () => {
    const sales = legacySales();
    sales.openCaixa1();
    await expect(sales.client.finalizeSale(scope, {
      idempotencyKey: 'idempotency-key-2', actorId: 'actor-id', discount: 0, subtotal: 10, total: 10,
      items: [{ productId: 'sumiu', name: 'Sumiu', unitPrice: 10, quantity: 1 }],
      payments: [{ method: 'dinheiro', amount: 10 }],
    })).rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND', statusCode: 422 });
    // Id no formato certo, mas fora do catálogo da empresa: o mesmo 422.
    sales.openCaixa1();
    await expect(sales.client.finalizeSale(scope, {
      idempotencyKey: 'idempotency-key-3', actorId: 'actor-id', discount: 0, subtotal: 10, total: 10,
      items: [{ productId: '99999999-9999-4999-8999-999999999999', name: 'Sumiu', unitPrice: 10, quantity: 1 }],
      payments: [{ method: 'dinheiro', amount: 10 }],
    })).rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND', statusCode: 422 });
    expect(sales.log).not.toContain('claim');
    expect(sales.log).not.toContain('insertSale');
  });

  it('F5-D3: total informado que não bate com os itens → 422 POS_SALE_TOTAL_MISMATCH, nada gravado; preço diferente do catálogo vale (F2-F1)', async () => {
    const sales = legacySales();
    sales.openCaixa1();
    await expect(sales.client.finalizeSale(scope, { ...legacySaleInput, idempotencyKey: 'idempotency-key-total', subtotal: 48, total: 48, payments: [{ method: 'dinheiro', amount: 48 }] }))
      .rejects.toMatchObject({ code: 'POS_SALE_TOTAL_MISMATCH', statusCode: 422 });
    expect(sales.log).toEqual([]);
    // Preço cobrado abaixo do catálogo (R$ 30,00 × 1,5 = R$ 45,00): a rota antiga aceita, como desde a F2-F1.
    sales.openCaixa1();
    const sold = await sales.client.finalizeSale(scope, { ...legacySaleInput, idempotencyKey: 'idempotency-key-preco', subtotal: 45, total: 45,
      items: [{ productId: PRODUTO, name: 'Produto', unitPrice: 30, quantity: 1.5 }], payments: [{ method: 'dinheiro', amount: 45 }] });
    expect(sold).toMatchObject({ total: 45, items: [expect.objectContaining({ unitPrice: 30, quantity: 1.5 })] });
  });

  it('FIX-F5-O4 M4: empate de meio centavo por linha — a soma da tela (meio para cima por linha) é aceita; grava o total do servidor (meio-par) e pagamentos, título e venda batem', async () => {
    // 0,5 kg × R$ 5,25 = 262,5 centavos: a tela (src/lib/money.ts) arredonda para cima (263) e o servidor por meio-par (262).
    const line = { productId: PRODUTO, name: 'Produto', unitPrice: 5.25, quantity: 0.5 };
    for (const [lines, screen, server] of [[2, 5.26, 524], [5, 13.15, 1310]] as const) {
      const sales = legacySales();
      sales.openCaixa1();
      const sold = await sales.client.finalizeSale(scope, {
        ...legacySaleInput, idempotencyKey: `idempotency-key-empate-${lines}`, subtotal: screen, total: screen,
        items: Array.from({ length: lines }, () => line), payments: [{ method: 'dinheiro', amount: screen }],
      });
      // A venda gravada é a do servidor (o resultado da v2 não muda); o pagamento informado é ajustado ao total (arredondamento).
      expect(sold, `${lines} linhas`).toMatchObject({ subtotal: server / 100, total: server / 100, payments: [{ method: 'dinheiro', amount: server / 100 }] });
      expect(sales.log.filter((entry) => entry.startsWith('finance:')), `${lines} linhas`).toEqual([`finance:dinheiro=${server / 100}`]);
      expect(sales.log.filter((entry) => entry.startsWith('insertCashSale')), `${lines} linhas`).toEqual([expect.stringContaining(String(server))]);
    }
    // Pix e dinheiro: o ajuste sai do dinheiro primeiro; diferença maior que a regra da tela (+1 centavo) continua 422.
    const mixed = legacySales();
    mixed.openCaixa1();
    const sold = await mixed.client.finalizeSale(scope, {
      ...legacySaleInput, idempotencyKey: 'idempotency-key-empate-misto', subtotal: 5.26, total: 5.26,
      items: [line, line], payments: [{ method: 'pix', amount: 3 }, { method: 'dinheiro', amount: 2.26 }],
    });
    expect(sold.payments).toEqual([{ method: 'pix', amount: 3 }, { method: 'dinheiro', amount: 2.24 }]);
    const far = legacySales();
    far.openCaixa1();
    await expect(far.client.finalizeSale(scope, {
      ...legacySaleInput, idempotencyKey: 'idempotency-key-empate-longe', subtotal: 5.28, total: 5.28,
      items: [line, line], payments: [{ method: 'dinheiro', amount: 5.28 }],
    })).rejects.toMatchObject({ code: 'POS_SALE_TOTAL_MISMATCH', statusCode: 422 });
    expect(far.log).toEqual([]);
  });

  it('FIX-F5-O4b M2: pagamentos conferidos contra o total do SERVIDOR — empate só em Pix (1 centavo), 2 centavos abaixo recusa, dinheiro + Pix', async () => {
    // Uma linha empatada (0,5 × R$ 5,25 = 262,5: tela 263, servidor 262) e uma sem diferença (0,5 × R$ 5,27 = 263,5: as duas
    // regras dão 264): tela 5,27, servidor 5,26. Só em Pix: aceita, e o Pix GRAVADO é o do servidor (o ajuste de 1 centavo).
    const tie = { productId: PRODUTO, name: 'Produto', unitPrice: 5.25, quantity: 0.5 };
    const even = { productId: PRODUTO, name: 'Produto', unitPrice: 5.27, quantity: 0.5 };
    const pixOnly = legacySales();
    pixOnly.openCaixa1();
    const sold = await pixOnly.client.finalizeSale(scope, {
      ...legacySaleInput, idempotencyKey: 'idempotency-key-empate-pix', subtotal: 5.27, total: 5.27, items: [tie, even], payments: [{ method: 'pix', amount: 5.27 }],
    });
    expect(sold).toMatchObject({ total: 5.26, payments: [{ method: 'pix', amount: 5.26 }] });
    expect(pixOnly.log.filter((entry) => entry.startsWith('finance:'))).toEqual(['finance:pix=5.26']);
    expect(pixOnly.log.filter((entry) => entry.startsWith('insertCashSale'))).toEqual([]);
    // Duas linhas empatadas (tela 5,26, servidor 5,24) só em Pix: 2 centavos sem dinheiro para absorver → recusa, nada gravado.
    const pixTwo = legacySales();
    pixTwo.openCaixa1();
    await expect(pixTwo.client.finalizeSale(scope, {
      ...legacySaleInput, idempotencyKey: 'idempotency-key-empate-pix-2', subtotal: 5.26, total: 5.26, items: [tie, tie], payments: [{ method: 'pix', amount: 5.26 }],
    })).rejects.toMatchObject({ code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409 });
    expect(pixTwo.log.filter((entry) => entry.startsWith('claim') || entry.startsWith('insertSale'))).toEqual([]);
    // Total informado 1 centavo abaixo do servidor (aceito) e pagamento mais 1 abaixo (2 abaixo do servidor): antes passava e a
    // falta entrava no dinheiro (gaveta 2 centavos abaixo do registrado); agora recusa.
    const short = legacySales();
    short.openCaixa1();
    await expect(short.client.finalizeSale(scope, {
      ...legacySaleInput, idempotencyKey: 'idempotency-key-dois-abaixo', subtotal: 49.99, total: 49.99, payments: [{ method: 'dinheiro', amount: 49.98 }],
    })).rejects.toMatchObject({ code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409 });
    expect(short.log.filter((entry) => entry.startsWith('insertSale') || entry.startsWith('insertCashSale'))).toEqual([]);
    // Dinheiro + Pix com o empate de 2 linhas: a sobra sai do dinheiro (o Pix fica como veio); o caixa recebe o dinheiro ajustado.
    const mixed = legacySales();
    mixed.openCaixa1();
    const both = await mixed.client.finalizeSale(scope, {
      ...legacySaleInput, idempotencyKey: 'idempotency-key-empate-dinheiro-pix', subtotal: 5.26, total: 5.26, items: [tie, tie],
      payments: [{ method: 'dinheiro', amount: 1.26 }, { method: 'pix', amount: 4 }],
    });
    expect(both.payments).toEqual([{ method: 'dinheiro', amount: 1.24 }, { method: 'pix', amount: 4 }]);
    expect(mixed.log.filter((entry) => entry.startsWith('insertCashSale'))).toEqual(['insertCashSale:124']);
  });

  it('FIX-F5-O4c B1: a recusa do empate só em Pix diz o total do servidor e a saída (detalhes em centavos)', async () => {
    const tie = { productId: PRODUTO, name: 'Produto', unitPrice: 5.25, quantity: 0.5 };
    // Duas linhas empatadas (tela 5,26, servidor 5,24) só em Pix: recusa com o total do servidor, o pago e o da tela.
    const pixTwo = legacySales();
    pixTwo.openCaixa1();
    const over = await pixTwo.client.finalizeSale(scope, {
      ...legacySaleInput, idempotencyKey: 'idempotency-key-o4c-pix-2', subtotal: 5.26, total: 5.26, items: [tie, tie], payments: [{ method: 'pix', amount: 5.26 }],
    }).then(() => null, (error: unknown) => error);
    expect(over).toMatchObject({
      code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409,
      details: { paidCents: 526, totalCents: 524, screenTotalCents: 526 },
    });
    expect((over as Error).message).toBe('A venda é R$ 5,24 (arredondamento dos itens por peso). Informe parte em dinheiro ou reduza o Pix/cartão para R$ 5,24.');
    // Pago ABAIXO do servidor (2 centavos): a mensagem de sempre (soma tem de bater), com os mesmos detalhes.
    const short = legacySales();
    short.openCaixa1();
    const under = await short.client.finalizeSale(scope, {
      ...legacySaleInput, idempotencyKey: 'idempotency-key-o4c-abaixo', subtotal: 49.99, total: 49.99, payments: [{ method: 'dinheiro', amount: 49.98 }],
    }).then(() => null, (error: unknown) => error);
    expect(under).toMatchObject({ code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409, details: { paidCents: 4998, totalCents: 5000, screenTotalCents: 5000 } });
    expect((under as Error).message).toContain('A soma dos pagamentos tem de bater com o total da venda');
    expect((under as Error).message).not.toMatch(/\b(the|is|payment|must)\b/iu);
  });

  // Junção O5 (pendência b, triagem F5-FIXO4C): o texto do empate de peso só vale quando a tela arredondou para cima
  // (tela > servidor) e o pago não passa do total da tela; dinheiro a mais (sem empate, ou acima da tela) volta ao texto do troco.
  it('Junção O5 (b): pago acima do total sem empate (ou acima da tela) → o texto do troco, com os mesmos detalhes', async () => {
    const TROCO = 'A soma dos pagamentos tem de bater com o total da venda (diferença de no máximo R$ 0,01, só de arredondamento). Confira os valores das formas de pagamento (no caixa antigo o troco não é lançado: informe em dinheiro só o valor da venda).';
    // Sem empate (tela = servidor = R$ 50,00) e R$ 50,10 em dinheiro: é troco, não arredondamento de peso.
    const cash = legacySales();
    cash.openCaixa1();
    const overCash = await cash.client.finalizeSale(scope, {
      ...legacySaleInput, idempotencyKey: 'idempotency-key-o5-troco', payments: [{ method: 'dinheiro', amount: 50.1 }],
    }).then(() => null, (error: unknown) => error);
    expect(overCash).toMatchObject({ code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409, details: { paidCents: 5010, totalCents: 5000, screenTotalCents: 5000 } });
    expect((overCash as Error).message).toBe(TROCO);
    expect(cash.log.filter((entry) => entry.startsWith('claim') || entry.startsWith('insertSale'))).toEqual([]);
    // Com empate (tela 5,26, servidor 5,24), mas Pix de R$ 5,30 (acima da tela): também não é o empate.
    const tie = { productId: PRODUTO, name: 'Produto', unitPrice: 5.25, quantity: 0.5 };
    const pixOver = legacySales();
    pixOver.openCaixa1();
    const overScreen = await pixOver.client.finalizeSale(scope, {
      ...legacySaleInput, idempotencyKey: 'idempotency-key-o5-acima-da-tela', subtotal: 5.26, total: 5.26, items: [tie, tie], payments: [{ method: 'pix', amount: 5.3 }],
    }).then(() => null, (error: unknown) => error);
    expect(overScreen).toMatchObject({ code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409, details: { paidCents: 530, totalCents: 524, screenTotalCents: 526 } });
    expect((overScreen as Error).message).toBe(TROCO);
  });

  it('FIX-F5-O4c M1: findSale acha UMA venda pelo id sem a leitura completa (com o teto em 1 e duas vendas, a lista recusa e a busca acha)', async () => {
    const env = fakeSaleV2Backend({ shiftOwner: 'actor-id' });
    const fake = new FakeClient();
    const client = repository(fake, undefined, new SaleV2Service(env.backend, { listAllMax: 1 }));
    fake.reads.push([{ ...openRegister, id: fakeShiftId, terminalId: fakeTerminalId }]);
    const first = await client.finalizeSale(scope, { ...legacySaleInput, idempotencyKey: 'idempotency-key-o4c-venda-1' });
    fake.reads.push([{ ...openRegister, id: fakeShiftId, terminalId: fakeTerminalId }]);
    const second = await client.finalizeSale(scope, { ...legacySaleInput, idempotencyKey: 'idempotency-key-o4c-venda-2' });
    await expect(client.listSales(scope)).rejects.toMatchObject({ code: 'POS_SALE_LIST_TOO_LARGE', statusCode: 422 });

    const sale = vi.spyOn(env.backend.repository, 'sale');
    const list = vi.spyOn(env.backend.repository, 'listSales');
    const scoped = { ...scope, businessUnitIds: ['22222222-2222-4222-8222-222222222222'] };
    await expect(client.findSale(scoped, first.id)).resolves.toMatchObject({ id: first.id, status: 'concluida', total: 50, items: [expect.objectContaining({ productId: PRODUTO })] });
    await expect(client.findSale(scoped, second.id)).resolves.toMatchObject({ id: second.id, status: 'concluida' });
    expect(list).not.toHaveBeenCalled();
    // O MESMO alcance da lista antiga: empresa, unidades da pessoa, sem "só os seus" (a lista antiga não aplicava).
    expect(sale.mock.calls.map(([, target, id, lock]) => [target, id, lock])).toEqual([
      [{ tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds: scoped.businessUnitIds }, first.id, 'none'],
      [{ tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds: scoped.businessUnitIds }, second.id, 'none'],
    ]);
    // Inexistente e id fora do formato → undefined (quem chama responde o "não encontrada" de sempre).
    await expect(client.findSale(scope, '99999999-9999-4999-8999-999999999999')).resolves.toBeUndefined();
    await expect(client.findSale(scope, 'nao-e-uuid')).resolves.toBeUndefined();
  });

  it('cancels a completed sale with immutable inventory and finance reversals', async () => {
    // F5-D3: o cancelamento da rota antiga usa o MESMO núcleo: venda FOR UPDATE (T1) → nota viva → estorno pelo valor exato
    // (T3–T5) → dinheiro do turno ATUAL (T6) → inserções (T7).
    const sales = legacySales();
    sales.openCaixa1();
    const sold = await sales.client.finalizeSale(scope, legacySaleInput);
    sales.log.length = 0;
    await expect(sales.client.cancelSale(scope, { id: sold.id, reason: 'Lançamento incorreto', operator: 'Operador', actorId: 'actor-id' }))
      .resolves.toMatchObject({ id: sold.id, status: 'cancelada', cancelReason: 'Lançamento incorreto', canceledBy: 'Operador' });
    const order = ['sale:update', 'fiscalLock', 'saleMovements', 'postStock:pos_reversal', 'refundCash:5000', 'markCanceled', 'reverseFinance', 'outbox:inventory_reversal,finance_reversal', 'salesSync:cancelar', 'commit'];
    const positions = order.map((step) => sales.log.findIndex((entry) => entry.startsWith(step)));
    expect(positions.every((position) => position >= 0), JSON.stringify(sales.log)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    const reversal = sales.requests[sales.requests.length - 1]!;
    expect(reversal).toEqual([expect.objectContaining({ kind: 'pos_reversal', productId: PRODUTO, qtyMilli: 1500, reversesMovementId: expect.any(String) })]);
    expect(reversal[0]!.valueCents).toBeUndefined();
  });

  it('keeps idempotent terminal states and rejects conflicting register transitions', async () => {
    const sales = legacySales();
    sales.openCaixa1();
    const sold = await sales.client.finalizeSale(scope, legacySaleInput);
    await sales.client.cancelSale(scope, { id: sold.id, reason: 'Anterior', operator: 'Operador', actorId: 'actor-id' });
    sales.log.length = 0;
    await expect(sales.client.cancelSale(scope, {
      id: sold.id, reason: 'Repetição', operator: 'Operador', actorId: 'actor-id',
    })).resolves.toMatchObject({ status: 'cancelada', cancelReason: 'Anterior' });
    expect(sales.log.filter((entry) => ['markCanceled', 'refundCash', 'reverseFinance'].some((step) => entry.startsWith(step)) || entry.startsWith('postStock'))).toEqual([]);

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
    // F5-D3: na ordem nova (turno por último) o estorno de estoque e o dinheiro vêm ANTES de marcar a venda; o UPDATE sem linha é
    // erro de domínio e a transação INTEIRA é desfeita (ROLLBACK): nada do estorno fica gravado e o financeiro nem é chamado.
    const sales = legacySales({ cancelConflict: true });
    sales.openCaixa1();
    const sold = await sales.client.finalizeSale(scope, legacySaleInput);
    sales.log.length = 0;
    await expect(sales.client.cancelSale(scope, { id: sold.id, reason: 'Lançamento incorreto', operator: 'Operador', actorId: 'actor-id' }))
      .rejects.toMatchObject({ code: 'POS_SALE_CANCEL_CONFLICT', statusCode: 409, message: 'A venda mudou enquanto era cancelada. Atualize a tela e tente de novo.' });
    expect(sales.log[sales.log.length - 1]).toBe('rollback');
    expect(sales.log).not.toContain('commit');
    expect(sales.log).not.toContain('reverseFinance');
    expect(sales.log).not.toContain('salesSync:cancelar');
  });
});
