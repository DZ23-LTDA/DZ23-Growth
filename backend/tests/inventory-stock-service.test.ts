import { describe, expect, it } from 'vitest';

import { crossesMinimumStock, expandInventoryStockItems, InventoryStockService } from '../api/src/inventory/inventory-stock.service.js';
import { InMemoryStockLedgerRepository, NoopInventoryAccountingPort, StockLedgerService } from '../api/src/inventory/ledger/index.js';

import type { InventoryStockLedger, StockProductRow } from '../api/src/inventory/inventory-stock.service.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { DatabaseClient } from '../api/src/database/connection/client.js';

/*
 * F2-I3: o estoque lê o catálogo novo (catalog_items/variações/componentes de kit) — nunca workspace_records.products.
 * F5-B2: TODA escrita passa pelo razão (`inventory/ledger`): estes testes usam o razão em MEMÓRIA (mesmas regras de escrita)
 * e um banco falso só para o catálogo (que continua lido por esta classe). As asserções de antes continuam (baixa
 * consolidada, mínimo, idempotência, serviço sem saldo, saldo insuficiente, produto ausente, estorno único, movimento
 * manual, unidade, kit, preço); as que contavam SQL do caminho antigo viraram asserções sobre o razão (lista de
 * correspondência no relatório da B2). Mensagens agora em português.
 */
type Row = Record<string, unknown>;

class FakeCatalogDb {
  readonly statements: string[] = [];
  constructor(private readonly catalog: Row[], private readonly kits: Row[] = []) {}
  async execute(query: { queryChunks?: unknown[] }) {
    const text = sqlText(query);
    this.statements.push(text);
    const ids = new Set(params(query));
    if (/catalog_kit_components/u.test(text)) return { rows: this.kits.filter((row) => ids.has(String(row.kit_id))) };
    if (/public\.catalog_items/u.test(text)) return { rows: this.catalog.filter((row) => ids.has(String(row.id))) };
    return { rows: [] };
  }
}
function sqlText(query: { queryChunks?: unknown[] }): string {
  return (query.queryChunks ?? []).map((chunk) => {
    if (chunk && typeof chunk === 'object' && 'value' in chunk && Array.isArray((chunk as { value: unknown }).value)) return ((chunk as { value: string[] }).value).join('');
    return '?';
  }).join('');
}
function params(query: { queryChunks?: unknown[] }): string[] {
  const found: string[] = [];
  const visit = (chunk: unknown): void => {
    if (typeof chunk === 'string') found.push(chunk);
    else if (chunk && typeof chunk === 'object' && 'queryChunks' in chunk) for (const inner of (chunk as { queryChunks: unknown[] }).queryChunks) visit(inner);
    else if (chunk && typeof chunk === 'object' && 'value' in chunk && !Array.isArray((chunk as { value: unknown }).value)) visit((chunk as { value: unknown }).value);
  };
  for (const chunk of query.queryChunks ?? []) visit(chunk);
  return found;
}
function database(fake: FakeCatalogDb | { execute: (query: { queryChunks?: unknown[] }) => Promise<{ rows: Row[] }> }) {
  return {
    getClient: () => fake,
    withTenantScope: <T>(_scope: unknown, handler: (client: unknown) => Promise<T>) => handler(fake),
  } as unknown as DatabaseService;
}
const scope = { tenantId: 'tenant-id', companyId: 'company-id' };
const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const KIT_ID = '22222222-2222-4222-8222-222222222222';
const SERVICE_ID = '33333333-3333-4333-8333-333333333333';
const UNIT_ID = '44444444-4444-4444-8444-444444444444';
const SALE_ID = '55555555-5555-4555-8555-555555555555';
const item = { productId: PRODUCT_ID, name: 'Produto', unitPrice: 10, quantity: 2 };
const catalogRow = { id: PRODUCT_ID, item_id: PRODUCT_ID, variant_id: null, type: 'produto', name: 'Produto', price: '10.00' };

function setup(catalog: Row[] = [catalogRow], kits: Row[] = []) {
  const repository = new InMemoryStockLedgerRepository();
  for (const row of catalog) repository.seedProduct(scope, { productId: String(row.id), name: String(row.name), type: row.type === 'servico' ? 'servico' : row.type === 'kit' ? 'kit' : 'produto' });
  repository.seedBusinessUnit(scope, { id: UNIT_ID, code: 'LOJA1', name: 'Loja 1' });
  // Junção F5 onda 6: o razão grava o fato contábil por padrão (H1). Aqui a transação é o banco FALSO (tem execute: o gravador
  // iria ao SQL) sobre o razão em memória: o fato contábil fica desligado (provado em inventory-accounting-events.test.ts).
  const ledger: InventoryStockLedger = { service: new StockLedgerService(repository, { today: () => '2026-12-13', accounting: new NoopInventoryAccountingPort() }), repository };
  const fake = new FakeCatalogDb(catalog, kits);
  const db = fake as unknown as DatabaseClient;
  /** Saldo inicial pelo próprio razão (entrada com custo), no depósito padrão da unidade (ou da empresa). */
  const stock = async (qtyMilli: number, businessUnitId: string | null = null, minStockMilli: number | null = null) => {
    const location = await ledger.service.resolveDefaultSalesLocation(db, scope, 'teste', businessUnitId);
    await repository.transaction(() => ledger.service.post(db, scope, 'teste', [{
      kind: 'purchase_receipt', productId: PRODUCT_ID, locationId: location.id, lotId: null, qtyMilli, valueCents: qtyMilli, origin: { kind: 'teste', id: 'saldo' },
      effectKey: `saldo:${qtyMilli}:${businessUnitId ?? 'empresa'}`, reason: 'Saldo inicial',
    }]));
    if (minStockMilli !== null) repository.setMinimum(scope, PRODUCT_ID, minStockMilli);
  };
  return { repository, ledger, fake, db, stock, service: new InventoryStockService(database(fake), ledger) };
}

describe('InventoryStockService (catálogo novo, escrita pelo razão)', () => {
  it('baixa os itens consolidados do saldo do catálogo e avisa ao cruzar o mínimo', async () => {
    const s = setup();
    await s.stock(10_000, null, 9_000);
    await expect(s.service.decrementForPosSale({ db: s.db, ...scope, saleId: SALE_ID, effectKey: 'sale-effect', items: [item, { ...item, quantity: 1 }], actorId: 'user-id', reason: 'Venda' }))
      .resolves.toEqual({ items: [{ ...item, quantity: 3 }], lowStockProductIds: [PRODUCT_ID] });
    expect(s.fake.statements.join('\n')).not.toMatch(/workspace_records/u);
    expect(s.fake.statements.some((statement) => /public\.catalog_items/u.test(statement))).toBe(true);
    expect(s.repository.companyRow(scope, PRODUCT_ID)).toMatchObject({ qtyMilli: 7_000, valueCents: 7_000 });
    expect(s.repository.movements(scope).at(-1)).toMatchObject({ kind: 'pos_sale', qtyMilli: -3_000, valueCents: -3_000, effectKey: `sale-effect:${PRODUCT_ID}`, originId: SALE_ID });
  });

  it('é idempotente, não baixa serviço e recusa saldo insuficiente ou item fora do catálogo', async () => {
    const s = setup([catalogRow, { ...catalogRow, id: SERVICE_ID, item_id: SERVICE_ID, type: 'servico' }]);
    await s.stock(10_000);
    const first = await s.service.decrementForPosSale({ db: s.db, ...scope, effectKey: 'duplicate', items: [item], actorId: 'user-id', reason: 'Venda' });
    expect(first.items).toEqual([item]);
    // Mesma chave de novo: o razão devolve o efeito gravado (repetição) e não baixa outra vez.
    await s.service.decrementForPosSale({ db: s.db, ...scope, effectKey: 'duplicate', items: [item], actorId: 'user-id', reason: 'Venda' });
    expect(s.repository.companyRow(scope, PRODUCT_ID)).toMatchObject({ qtyMilli: 8_000 });
    // Venda gravada pelo caminho antigo (chave exata, antes da B2) também não baixa de novo.
    s.repository.seedLegacyMovement(scope, { productId: PRODUCT_ID, kind: 'pos_sale', qtyMilli: -1_000, effectKey: 'venda-antiga' }, { beforeOpening: true });
    await expect(s.service.decrementForPosSale({ db: s.db, ...scope, effectKey: 'venda-antiga', items: [item], actorId: 'user-id', reason: 'Venda' })).resolves.toEqual({ items: [], lowStockProductIds: [] });

    const serviceItem = { ...item, productId: SERVICE_ID };
    const before = s.repository.movements(scope).length;
    await expect(s.service.decrementForPosSale({ db: s.db, ...scope, effectKey: 'service', items: [serviceItem], actorId: 'user-id', reason: 'Venda' })).resolves.toEqual({ items: [serviceItem], lowStockProductIds: [] });
    expect(s.repository.movements(scope)).toHaveLength(before);

    await expect(s.service.decrementForPosSale({ db: s.db, ...scope, effectKey: 'low', items: [{ ...item, quantity: 50 }], actorId: 'user-id', reason: 'Venda' }))
      .rejects.toMatchObject({ code: 'POS_INSUFFICIENT_STOCK', statusCode: 409 });

    // Item novo do catálogo sem nenhuma entrada: saldo zero, não vende sem estoque.
    const fresh = setup();
    await expect(fresh.service.decrementForPosSale({ db: fresh.db, ...scope, effectKey: 'fresh', items: [item], actorId: 'user-id', reason: 'Venda' }))
      .rejects.toMatchObject({ code: 'POS_INSUFFICIENT_STOCK', statusCode: 409 });

    const missing = setup([]);
    await expect(missing.service.decrementForPosSale({ db: missing.db, ...scope, effectKey: 'missing', items: [item], actorId: 'user-id', reason: 'Venda' })).rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND' });

    const priceChanged = setup([{ ...catalogRow, price: '12.00' }]);
    await expect(priceChanged.service.decrementForPosSale({ db: priceChanged.db, ...scope, effectKey: 'price', items: [item], actorId: 'user-id', reason: 'Venda' })).rejects.toMatchObject({ code: 'POS_PRODUCT_PRICE_MISMATCH' });
  });

  it('kit baixa os componentes do catálogo (quantidade × componente)', async () => {
    const s = setup([{ id: KIT_ID, item_id: KIT_ID, variant_id: null, type: 'kit', name: 'Kit', price: '30.00' }, catalogRow], [{ kit_id: KIT_ID, product_id: PRODUCT_ID, quantity: '2.0000' }]);
    await s.stock(10_000);
    const effect = await s.service.decrementForPosSale({ db: s.db, ...scope, effectKey: 'kit', items: [{ productId: KIT_ID, name: 'Kit', unitPrice: 30, quantity: 2 }], actorId: 'user-id', reason: 'Venda' });
    expect(effect.items).toEqual([{ productId: PRODUCT_ID, name: 'Produto', unitPrice: 10, quantity: 4 }]);
    expect(s.fake.statements.some((statement) => /public\.catalog_kit_components/u.test(statement))).toBe(true);
    expect(s.repository.companyRow(scope, PRODUCT_ID)).toMatchObject({ qtyMilli: 6_000 });
  });

  it('estorna uma venda original só uma vez (pelo valor exato da saída)', async () => {
    const s = setup();
    await s.stock(5_000);
    await s.service.decrementForPosSale({ db: s.db, ...scope, saleId: SALE_ID, effectKey: 'sale-effect', items: [item], actorId: 'user-id', reason: 'Venda' });
    expect(s.repository.companyRow(scope, PRODUCT_ID)).toMatchObject({ qtyMilli: 3_000, valueCents: 3_000 });
    await expect(s.service.reversePosSale({ db: s.db, ...scope, saleId: SALE_ID, effectKey: 'reversal', originalEffectKey: 'sale-effect', items: [item], actorId: 'user-id', reason: 'Cancelamento' })).resolves.toBeUndefined();
    expect(s.repository.companyRow(scope, PRODUCT_ID)).toMatchObject({ qtyMilli: 5_000, valueCents: 5_000 });
    const sale = s.repository.movements(scope).find((row) => row.kind === 'pos_sale')!;
    expect(s.repository.movements(scope).at(-1)).toMatchObject({ kind: 'pos_reversal', reversesMovementId: sale.id, qtyMilli: 2_000, valueCents: 2_000 });
    await s.service.reversePosSale({ db: s.db, ...scope, saleId: SALE_ID, effectKey: 'reversal', originalEffectKey: 'sale-effect', items: [item], actorId: 'user-id', reason: 'Cancelamento' });
    expect(s.repository.companyRow(scope, PRODUCT_ID)).toMatchObject({ qtyMilli: 5_000 });

    const absent = setup();
    await expect(absent.service.reversePosSale({ db: absent.db, ...scope, effectKey: 'reversal', originalEffectKey: 'missing', items: [item], actorId: 'user-id', reason: 'Cancelamento' })).resolves.toBeUndefined();
    expect(absent.repository.movements(scope)).toHaveLength(0);
  });

  it('estorno de venda gravada antes da B2 (legado) volta para o depósito padrão pelo custo médio atual', async () => {
    const s = setup();
    await s.stock(4_000);
    // Venda gravada antes da abertura (o efeito já está no saldo aberto): o estorno volta pelo custo médio atual.
    s.repository.seedLegacyMovement(scope, { productId: PRODUCT_ID, kind: 'pos_sale', qtyMilli: -1_000, effectKey: 'venda-legada' }, { beforeOpening: true });
    await s.service.reversePosSale({ db: s.db, ...scope, effectKey: 'estorno-legado', originalEffectKey: 'venda-legada', items: [{ ...item, quantity: 1 }], actorId: 'user-id', reason: 'Cancelamento' });
    expect(s.repository.movements(scope).at(-1)).toMatchObject({ kind: 'pos_reversal', qtyMilli: 1_000, valueCents: 1_000, effectKey: `estorno-legado:${PRODUCT_ID}` });
    // Depois da abertura, uma gravação pelo caminho antigo deixa a empresa ≠ Σ depósitos: o razão recusa encadear nela.
    s.repository.seedLegacyMovement(scope, { productId: PRODUCT_ID, kind: 'output', qtyMilli: -1_000, effectKey: 'saida-legada-depois' });
    await expect(s.service.decrementForPosSale({ db: s.db, ...scope, effectKey: 'depois', items: [{ ...item, quantity: 1 }], actorId: 'user-id', reason: 'Venda' }))
      .rejects.toMatchObject({ code: 'INVENTORY_LEDGER_INCONSISTENT', statusCode: 409 });
  });

  it('registra entrada, saída e ajuste manuais idempotentes e lista os movimentos', async () => {
    const s = setup();
    await s.stock(10_000);
    s.repository.seedLegacyMovement(scope, { productId: PRODUCT_ID, kind: 'entry', qtyMilli: 2_000, effectKey: 'inventory-manual:tenant-id:company-id:legacy:idem' }, { beforeOpening: true });
    await expect(s.service.recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'entrada', quantity: 2, actorId: 'user-id', idempotencyKey: 'idem' })).resolves.toMatchObject({ type: 'entrada', quantity: 2 });

    for (const type of ['entrada', 'saida', 'ajuste'] as const) {
      const fresh = setup();
      await fresh.stock(10_000);
      await expect(fresh.service.recordManualMovement({ ...scope, productId: PRODUCT_ID, type, quantity: 2, actorId: 'user-id', idempotencyKey: type })).resolves.toMatchObject({ productId: PRODUCT_ID, type, quantity: expect.any(Number) });
      expect(fresh.fake.statements.join('\n')).not.toMatch(/workspace_records/u);
      const again = await fresh.service.recordManualMovement({ ...scope, productId: PRODUCT_ID, type, quantity: 2, actorId: 'user-id', idempotencyKey: type });
      expect(again).toMatchObject({ type: type === 'ajuste' ? 'ajuste' : type });
      expect(fresh.repository.movements(scope).filter((row) => row.effectKey?.startsWith('inventory-manual'))).toHaveLength(1);
    }
    const ajuste = setup();
    await ajuste.stock(10_000);
    await expect(ajuste.service.recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'ajuste', quantity: 2, actorId: 'user-id', idempotencyKey: 'abs' })).resolves.toMatchObject({ previousStock: 10, resultingStock: 2, quantity: 8 });

    const existingRow = { id: 'movement-id', product_id: PRODUCT_ID, movement_type: 'entry', quantity: '2', previous_stock: '8', resulting_stock: '10', reason: 'Reposição', effect_key: 'manual', created_at: new Date('2026-07-30T10:00:00.000Z') };
    const list = { execute: async () => ({ rows: [existingRow, { ...existingRow, id: 'output-id', movement_type: 'pos_sale', quantity: '-1' }] }) };
    await expect(new InventoryStockService(database(list)).listMovements({ ...scope, productId: PRODUCT_ID })).resolves.toEqual([expect.objectContaining({ type: 'entrada' }), expect.objectContaining({ type: 'saida' })]);
  });

  it('atualiza o saldo da unidade e o da empresa na mesma transação', async () => {
    const s = setup();
    await s.stock(4_000, UNIT_ID);
    const movement = await s.service.recordManualMovement({
      ...scope, businessUnitId: UNIT_ID, productId: PRODUCT_ID, type: 'entrada', quantity: 2, actorId: 'user-id', idempotencyKey: 'unit-entry',
    });
    expect(movement).toMatchObject({ businessUnitId: UNIT_ID, previousStock: 4, resultingStock: 6 });
    expect(s.repository.unitBalance(scope, UNIT_ID, PRODUCT_ID)).toBe(6_000);
    expect(s.repository.companyRow(scope, PRODUCT_ID)).toMatchObject({ qtyMilli: 6_000 });
    expect(s.repository.locationRows(scope).find((location) => location.businessUnitId === UNIT_ID)).toMatchObject({ code: 'UN-LOJA1', isDefaultForSales: true });
  });

  it('recusa movimento manual de serviço ou kit, saldo negativo, item ausente e falta de banco', async () => {
    await expect(new InventoryStockService().recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'entrada', quantity: 1, actorId: 'user-id', idempotencyKey: 'x' })).rejects.toThrow('INVENTORY_DATABASE_REQUIRED');
    await expect(new InventoryStockService().listMovements(scope)).rejects.toThrow('INVENTORY_DATABASE_REQUIRED');
    for (const type of ['servico', 'kit']) {
      const s = setup([{ ...catalogRow, type }]);
      await expect(s.service.recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'entrada', quantity: 1, actorId: 'user-id', idempotencyKey: type })).rejects.toMatchObject({ code: 'INVENTORY_SERVICE_ITEM_UNSUPPORTED' });
    }
    const negative = setup();
    await negative.stock(1_000);
    await expect(negative.service.recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'saida', quantity: 2, actorId: 'user-id', idempotencyKey: 'negative' })).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    const absent = setup([]);
    await expect(absent.service.recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'entrada', quantity: 1, actorId: 'user-id', idempotencyKey: 'absent' })).rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND' });
  });

  it('mensagens em português (nenhuma palavra da lista proibida)', async () => {
    const forbidden = /\b(the|is|was|not|already|required|invalid)\b/iu;
    const s = setup();
    const errors: unknown[] = [];
    await s.service.decrementForPosSale({ db: s.db, ...scope, effectKey: 'pt', items: [item], actorId: 'user-id', reason: 'Venda' }).catch((error: unknown) => errors.push(error));
    const priceChanged = setup([{ ...catalogRow, price: '12.00' }]);
    await priceChanged.service.decrementForPosSale({ db: priceChanged.db, ...scope, effectKey: 'pt2', items: [item], actorId: 'user-id', reason: 'Venda' }).catch((error: unknown) => errors.push(error));
    const missing = setup([]);
    await missing.service.decrementForPosSale({ db: missing.db, ...scope, effectKey: 'pt3', items: [item], actorId: 'user-id', reason: 'Venda' }).catch((error: unknown) => errors.push(error));
    const kit = setup([{ ...catalogRow, type: 'kit' }]);
    await kit.service.recordManualMovement({ ...scope, productId: PRODUCT_ID, type: 'entrada', quantity: 1, actorId: 'user-id', idempotencyKey: 'pt4' }).catch((error: unknown) => errors.push(error));
    expect(errors).toHaveLength(4);
    for (const error of errors) expect((error as Error).message).not.toMatch(forbidden);
  });
});

describe('cálculos do estoque sobre o catálogo', () => {
  const product = (id: string, type: StockProductRow['type'], priceCents: number, name = id): StockProductRow => ({ id, itemId: id, type, name, priceCents });

  it('expande kit, consolida componentes e confere o preço do catálogo', () => {
    const products = new Map([[KIT_ID, product(KIT_ID, 'kit', 3000, 'Kit')], [PRODUCT_ID, product(PRODUCT_ID, 'produto', 1000, 'Produto')]]);
    const components = new Map([[KIT_ID, [{ productId: PRODUCT_ID, quantity: 2 }]]]);
    expect(expandInventoryStockItems(products, components, [{ productId: KIT_ID, name: 'Kit', unitPrice: 30, quantity: 2 }])).toEqual([{ ...item, quantity: 4 }]);
    // F5-B2: mensagens em português ("price changed" → "mudou no catálogo"; "has no components" → "sem componentes";
    // "invalid component" → "não é produto"). Mesmos códigos e mesmos casos.
    expect(() => expandInventoryStockItems(products, components, [{ productId: KIT_ID, name: 'Kit', unitPrice: 31, quantity: 1 }])).toThrow('mudou no catálogo');
    expect(() => expandInventoryStockItems(products, new Map(), [{ productId: KIT_ID, name: 'Kit', unitPrice: 30, quantity: 1 }])).toThrow('sem componentes');
    const withService = new Map([...products, [SERVICE_ID, product(SERVICE_ID, 'servico', 500)]]);
    expect(() => expandInventoryStockItems(withService, new Map([[KIT_ID, [{ productId: SERVICE_ID, quantity: 1 }]]]), [{ productId: KIT_ID, name: 'Kit', unitPrice: 30, quantity: 1 }])).toThrow('não é produto');
    // Fator de 4 casas pela NBR 5891 (1,500 × 0,3333 = 0,49995 → 0,500), sem float.
    expect(expandInventoryStockItems(products, new Map([[KIT_ID, [{ productId: PRODUCT_ID, quantity: 0.3333, factor4: 3_333 }]]]), [{ productId: KIT_ID, name: 'Kit', unitPrice: 30, quantity: 1.5 }]))
      .toEqual([{ ...item, quantity: 0.5 }]);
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
