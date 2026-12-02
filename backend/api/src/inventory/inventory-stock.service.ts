import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';

import { PosError } from '../pos/pos.errors.js';

import type { DatabaseClient, DatabaseTransaction } from '../database/connection/client.js';
import type { DatabaseService } from '../database/index.js';
import type { PosSaleItem, PosScope } from '../pos/pos.types.js';

/**
 * F2-I3: o estoque lê o CATÁLOGO NOVO (`catalog_items` / `catalog_item_variants` / `catalog_kit_components`)
 * e o saldo da empresa fica em `inventory_item_stock` (um por item ou variação; antes em
 * `workspace_records.products.data.stock`, copiado pela migração 20261202002600 para o item de mesmo
 * id). O PDV vende item criado só no catálogo novo: serviço sem saldo; produto (ou variação) com o
 * saldo que as entradas registraram — sem linha de saldo, o saldo é zero. Kit não tem saldo próprio:
 * baixa os componentes. Toda mudança de saldo grava movimento em `inventory_stock_movements` na mesma
 * transação (o gatilho adiado `trg_inventory_item_stock_ledger` recusa saldo sem movimento).
 */
export type StockProductRow = {
  /** Id que o PDV vende (item ou variação). */
  id: string;
  itemId: string;
  variantId?: string;
  type: 'produto' | 'servico' | 'kit';
  name: string;
  /** Preço de venda do catálogo em centavos (variação sem preço usa o do item). */
  priceCents: number;
};

export type KitComponent = { productId: string; quantity: number };

type StockLevel = { stock: number; minStock?: number };

type ScopedDatabaseClient = DatabaseClient | DatabaseTransaction;

type StockEffectInput = PosScope & {
  db: ScopedDatabaseClient;
  businessUnitId?: string;
  saleId?: string;
  effectKey: string;
  items: PosSaleItem[];
  actorId: string;
  reason: string;
};

export type PosInventoryEffect = {
  items: PosSaleItem[];
  lowStockProductIds: string[];
};

export type InventoryMovementView = {
  id: string;
  productId: string;
  businessUnitId?: string;
  type: 'entrada' | 'saida' | 'ajuste';
  quantity: number;
  reason?: string;
  reference?: string;
  previousStock: number;
  resultingStock: number;
  createdAt: string;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export class InventoryStockService {
  constructor(private readonly database?: DatabaseService) {}

  async decrementForPosSale(input: StockEffectInput): Promise<PosInventoryEffect> {
    if (await effectExists(input.db, input, input.effectKey)) return { items: [], lowStockProductIds: [] };
    const items = consolidateItems(input.items);
    const products = await loadCatalogProducts(input.db, input, items.map((item) => item.productId));
    const components = await loadKitComponents(input.db, input, kitIdsOf(products, items));
    const missing = [...new Set([...components.values()].flat().map((component) => component.productId))].filter((id) => !products.has(id));
    if (missing.length > 0) for (const [id, row] of await loadCatalogProducts(input.db, input, missing)) products.set(id, row);
    const stockItems = expandInventoryStockItems(products, components, items);
    const physical = stockItems.filter((item) => requiredProduct(products, item.productId).type === 'produto');
    const levels = await lockStock(input.db, input, physical.map((item) => requiredProduct(products, item.productId)), input.actorId);
    const lowStockProductIds: string[] = [];

    for (const item of physical) {
      const level = requiredLevel(levels, item.productId);
      const previousStock = level.stock;
      if (previousStock < item.quantity) {
        throw new PosError(
          'POS_INSUFFICIENT_STOCK',
          `Insufficient stock for product ${item.productId}.`,
          409,
        );
      }
      const resultingStock = normalizeQuantity(previousStock - item.quantity);
      if (crossesMinimumStock(previousStock, resultingStock, level.minStock)) {
        lowStockProductIds.push(item.productId);
      }
      await persistStock(input.db, input, item.productId, resultingStock, input.actorId);
      await insertMovement(input.db, input, {
        productId: item.productId,
        movementType: 'pos_sale',
        quantity: -item.quantity,
        previousStock,
        resultingStock,
      });
    }
    return { items: stockItems, lowStockProductIds: [...new Set(lowStockProductIds)] };
  }

  /**
   * Devolve ao saldo o que a venda baixou. `items` são os itens FÍSICOS gravados no efeito da venda
   * (componentes do kit já expandidos); serviço e item sem cadastro físico não voltam.
   */
  async reversePosSale(input: StockEffectInput & { originalEffectKey: string }): Promise<void> {
    if (await effectExists(input.db, input, input.effectKey)) return;
    if (!await effectExists(input.db, input, input.originalEffectKey)) return;
    const items = consolidateItems(input.items);
    const products = await loadCatalogProducts(input.db, input, items.map((item) => item.productId));
    const physical = items.filter((item) => requiredProduct(products, item.productId).type === 'produto');
    const levels = await lockStock(input.db, input, physical.map((item) => requiredProduct(products, item.productId)), input.actorId);

    for (const item of physical) {
      const previousStock = requiredLevel(levels, item.productId).stock;
      const resultingStock = normalizeQuantity(previousStock + item.quantity);
      await persistStock(input.db, input, item.productId, resultingStock, input.actorId);
      await insertMovement(input.db, input, {
        productId: item.productId,
        movementType: 'pos_reversal',
        quantity: item.quantity,
        previousStock,
        resultingStock,
      });
    }
  }

  async recordManualMovement(input: PosScope & {
    businessUnitId?: string;
    productId: string;
    type: 'entrada' | 'saida' | 'ajuste';
    quantity: number;
    reason?: string;
    actorId: string;
    idempotencyKey: string;
  }): Promise<InventoryMovementView> {
    if (!this.database) throw new Error('INVENTORY_DATABASE_REQUIRED');
    return this.database.withTenantScope(input, async (db) => {
      const effectKey = `inventory-manual:${input.tenantId}:${input.companyId}:${input.businessUnitId ?? 'legacy'}:${input.idempotencyKey}`;
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${effectKey}, 0))`);
      const existing = await movementByEffect(db, input, effectKey);
      if (existing) return existing;

      const products = await loadCatalogProducts(db, input, [input.productId]);
      const product = requiredProduct(products, input.productId);
      if (product.type !== 'produto') {
        throw new PosError('INVENTORY_SERVICE_ITEM_UNSUPPORTED', 'Services and kits do not have their own physical stock.', 409);
      }
      const levels = await lockStock(db, input, [product], input.actorId);
      const previousStock = requiredLevel(levels, product.id).stock;
      const businessUnitId = input.businessUnitId;
      const previousUnitStock = businessUnitId
        ? await lockUnitBalance(db, { ...input, businessUnitId }, product.id, input.actorId)
        : previousStock;
      const resultingUnitStock = input.type === 'entrada'
        ? normalizeQuantity(previousUnitStock + input.quantity)
        : input.type === 'saida'
          ? normalizeQuantity(previousUnitStock - input.quantity)
          : normalizeQuantity(input.quantity);
      if (resultingUnitStock < 0) {
        throw new PosError('INVENTORY_INSUFFICIENT_STOCK', 'Stock cannot become negative.', 409);
      }
      const delta = normalizeQuantity(resultingUnitStock - previousUnitStock);
      const resultingStock = normalizeQuantity(previousStock + delta);
      if (resultingStock < 0) {
        throw new PosError('INVENTORY_LEDGER_INCONSISTENT', 'Company stock cannot become negative.', 409);
      }
      if (businessUnitId) {
        await persistUnitBalance(db, { ...input, businessUnitId }, product.id, resultingUnitStock, input.actorId);
      }
      await persistStock(db, input, product.id, resultingStock, input.actorId);
      return insertMovement(db, {
        db,
        ...input,
        effectKey,
        items: [],
        reason: input.reason ?? manualReason(input.type),
      }, {
        productId: product.id,
        movementType: input.type === 'entrada' ? 'entry' : input.type === 'saida' ? 'output' : 'adjustment',
        quantity: delta,
        previousStock,
        resultingStock,
        ...(businessUnitId ? { previousUnitStock, resultingUnitStock } : {}),
      });
    });
  }

  async listMovements(scope: PosScope & { productId?: string; businessUnitIds?: string[]; includeLegacy?: boolean }): Promise<InventoryMovementView[]> {
    if (!this.database) throw new Error('INVENTORY_DATABASE_REQUIRED');
    const productFilter = scope.productId ? sql`AND product_id::text = ${scope.productId}` : sql``;
    const unitFilter = scope.includeLegacy
      ? sql`AND business_unit_id IS NULL`
      : scope.businessUnitIds?.length
        ? sql`AND business_unit_id::text IN (${sql.join(scope.businessUnitIds.map((id) => sql`${id}`), sql`, `)})`
        : sql`AND FALSE`;
    const result = await this.database.withTenantScope(scope, async (db) => db.execute(sql`
        SELECT id::text, product_id::text AS product_id, business_unit_id::text AS business_unit_id,
          movement_type, quantity::text,
          COALESCE(previous_unit_stock, previous_stock)::text AS previous_stock,
          COALESCE(resulting_unit_stock, resulting_stock)::text AS resulting_stock,
          reason, effect_key, created_at
        FROM inventory_stock_movements
        WHERE tenant_id = ${scope.tenantId}
          AND company_id = ${scope.companyId}
          ${productFilter}
          ${unitFilter}
        ORDER BY created_at DESC
        LIMIT 500
      `));
    return result.rows.map(toMovementView);
  }

  async productBalances(scope: PosScope & { businessUnitIds: string[]; productIds?: string[] }): Promise<Map<string, number>> {
    if (!this.database) throw new Error('INVENTORY_DATABASE_REQUIRED');
    if (scope.businessUnitIds.length === 0) return new Map();
    const productFilter = scope.productIds?.length
      ? sql`AND product_id::text IN (${sql.join(scope.productIds.map((id) => sql`${id}`), sql`, `)})`
      : sql``;
    const result = await this.database.withTenantScope(scope, async (db) => db.execute(sql`
      SELECT product_id::text AS product_id, SUM(stock)::text AS stock
      FROM inventory_stock_balances
      WHERE tenant_id = ${scope.tenantId}
        AND company_id = ${scope.companyId}
        AND business_unit_id::text IN (${sql.join(scope.businessUnitIds.map((id) => sql`${id}`), sql`, `)})
        ${productFilter}
      GROUP BY product_id
    `));
    return new Map(result.rows.map((row) => [String(row.product_id), normalizeQuantity(Number(row.stock))]));
  }

  async hasBusinessUnits(scope: PosScope): Promise<boolean> {
    if (!this.database) throw new Error('INVENTORY_DATABASE_REQUIRED');
    const result = await this.database.withTenantScope(scope, async (db) => db.execute(sql`
      SELECT 1 FROM business_units
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
      LIMIT 1
    `));
    return result.rows.length > 0;
  }
}

/**
 * Kits viram os componentes físicos (quantidade do kit × quantidade do componente); serviço e
 * produto passam como estão. Confere o preço do carrinho com o do catálogo (1 centavo de folga).
 */
export function expandInventoryStockItems(
  products: Map<string, StockProductRow>,
  components: Map<string, KitComponent[]>,
  saleItems: PosSaleItem[],
): PosSaleItem[] {
  const expanded: PosSaleItem[] = [];
  for (const item of saleItems) {
    const product = requiredProduct(products, item.productId);
    assertCatalogIdentity(product, item);
    if (product.type !== 'kit') { expanded.push(item); continue; }
    const parts = components.get(product.id) ?? [];
    if (parts.length === 0) throw new PosError('POS_KIT_COMPONENTS_REQUIRED', `Kit ${product.id} has no components.`, 409);
    for (const component of parts) {
      const componentProduct = requiredProduct(products, component.productId);
      if (componentProduct.type !== 'produto') throw new PosError('POS_KIT_COMPONENT_INVALID', `Kit ${product.id} contains an invalid component.`, 409);
      expanded.push({
        productId: componentProduct.id,
        name: componentProduct.name,
        unitPrice: componentProduct.priceCents / 100,
        quantity: normalizeQuantity(item.quantity * component.quantity),
      });
    }
  }
  return consolidateItems(expanded);
}

function kitIdsOf(products: Map<string, StockProductRow>, items: PosSaleItem[]): string[] {
  return [...new Set(items.map((item) => products.get(item.productId)).filter((product): product is StockProductRow => product?.type === 'kit').map((product) => product.id))];
}

function consolidateItems(items: PosSaleItem[]): PosSaleItem[] {
  const grouped = new Map<string, PosSaleItem>();
  for (const item of items) {
    const current = grouped.get(item.productId);
    grouped.set(item.productId, current
      ? { ...current, quantity: normalizeQuantity(current.quantity + item.quantity) }
      : { ...item, quantity: normalizeQuantity(item.quantity) });
  }
  return [...grouped.values()].sort((left, right) => left.productId.localeCompare(right.productId));
}

/** Item (ou variação) do catálogo, não excluído, desta empresa. Id que não é UUID nunca acha nada. */
async function loadCatalogProducts(db: ScopedDatabaseClient, scope: PosScope, productIds: string[]): Promise<Map<string, StockProductRow>> {
  const ids = [...new Set(productIds)].filter((id) => UUID_PATTERN.test(id));
  if (ids.length === 0) return new Map();
  const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const result = await db.execute(sql`
    SELECT i.id::text AS id, i.id::text AS item_id, NULL::text AS variant_id, i.type, i.name, i.sale_price::text AS price
      FROM public.catalog_items i
     WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
       AND i.deleted_at IS NULL AND i.id::text IN (${list})
    UNION ALL
    SELECT v.id::text AS id, v.item_id::text AS item_id, v.id::text AS variant_id, i.type, i.name,
           COALESCE(v.sale_price, i.sale_price)::text AS price
      FROM public.catalog_item_variants v
      JOIN public.catalog_items i ON i.id = v.item_id AND i.tenant_id = v.tenant_id AND i.company_id = v.company_id
     WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId}
       AND v.deleted_at IS NULL AND i.deleted_at IS NULL AND v.id::text IN (${list})
  `);
  return new Map((result.rows as Array<Record<string, unknown>>).map((row) => {
    const product: StockProductRow = {
      id: String(row.id),
      itemId: String(row.item_id),
      ...(typeof row.variant_id === 'string' && row.variant_id ? { variantId: row.variant_id } : {}),
      type: row.type === 'servico' ? 'servico' : row.type === 'kit' ? 'kit' : 'produto',
      name: String(row.name),
      priceCents: numericCents(row.price),
    };
    return [product.id, product];
  }));
}

async function loadKitComponents(db: ScopedDatabaseClient, scope: PosScope, kitIds: string[]): Promise<Map<string, KitComponent[]>> {
  if (kitIds.length === 0) return new Map();
  const result = await db.execute(sql`
    SELECT kit_item_id::text AS kit_id, COALESCE(component_variant_id, component_item_id)::text AS product_id, quantity::text AS quantity
      FROM public.catalog_kit_components
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL
       AND kit_item_id::text IN (${sql.join(kitIds.map((id) => sql`${id}`), sql`, `)})
     ORDER BY kit_item_id, position, id
  `);
  const components = new Map<string, KitComponent[]>();
  for (const row of result.rows as Array<Record<string, unknown>>) {
    const quantity = finiteNumber(row.quantity);
    if (quantity === undefined || quantity <= 0) continue;
    const kitId = String(row.kit_id);
    components.set(kitId, [...(components.get(kitId) ?? []), { productId: String(row.product_id), quantity }]);
  }
  return components;
}

/**
 * Trava o saldo da empresa dos produtos (cria a linha zerada de quem ainda não tem — item novo do
 * catálogo) e devolve saldo e mínimo. Ordem fixa por id (sem impasse entre vendas simultâneas).
 */
async function lockStock(db: ScopedDatabaseClient, scope: PosScope, products: StockProductRow[], actorId: string): Promise<Map<string, StockLevel>> {
  const unique = [...new Map(products.map((product) => [product.id, product])).values()].sort((left, right) => left.id.localeCompare(right.id));
  if (unique.length === 0) return new Map();
  await db.execute(sql`
    INSERT INTO public.inventory_item_stock (tenant_id, company_id, product_id, item_id, variant_id, stock, created_by, updated_by)
    VALUES ${sql.join(unique.map((product) => sql`(${scope.tenantId}, ${scope.companyId}, ${product.id}::uuid, ${product.itemId}::uuid, ${product.variantId ?? null}::uuid, 0, ${actorId}, ${actorId})`), sql`, `)}
    ON CONFLICT (tenant_id, company_id, product_id) DO NOTHING
  `);
  const result = await db.execute(sql`
    SELECT product_id::text AS product_id, stock::text AS stock, min_stock::text AS min_stock
      FROM public.inventory_item_stock
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
       AND product_id::text IN (${sql.join(unique.map((product) => sql`${product.id}`), sql`, `)})
     ORDER BY product_id
     FOR UPDATE
  `);
  return new Map((result.rows as Array<Record<string, unknown>>).map((row) => {
    const stock = finiteNumber(row.stock);
    if (stock === undefined || stock < 0) {
      throw new PosError('POS_PRODUCT_STOCK_INVALID', `Product ${String(row.product_id)} has invalid stock.`, 409);
    }
    const minimum = finiteNumber(row.min_stock);
    return [String(row.product_id), {
      stock: normalizeQuantity(stock),
      ...(minimum !== undefined && minimum > 0 ? { minStock: normalizeQuantity(minimum) } : {}),
    }];
  }));
}

function requiredProduct(products: Map<string, StockProductRow>, productId: string): StockProductRow {
  const product = products.get(productId);
  if (!product) throw new PosError('POS_PRODUCT_NOT_FOUND', `Product ${productId} was not found.`, 404);
  return product;
}

function requiredLevel(levels: Map<string, StockLevel>, productId: string): StockLevel {
  const level = levels.get(productId);
  if (!level) throw new PosError('POS_PRODUCT_STOCK_INVALID', `Product ${productId} has invalid stock.`, 409);
  return level;
}

function assertCatalogIdentity(product: StockProductRow, item: PosSaleItem): void {
  if (!Number.isFinite(item.unitPrice) || Math.abs(Math.round(item.unitPrice * 100) - product.priceCents) > 1) {
    throw new PosError('POS_PRODUCT_PRICE_MISMATCH', `Product ${product.id} price changed. Refresh the cart.`, 409);
  }
}

export function crossesMinimumStock(previousStock: number, resultingStock: number, minimumStock: number | undefined): boolean {
  return minimumStock !== undefined && minimumStock > 0 && previousStock > minimumStock && resultingStock <= minimumStock;
}

async function persistStock(db: ScopedDatabaseClient, scope: PosScope, productId: string, stock: number, actorId: string): Promise<void> {
  await db.execute(sql`
    UPDATE public.inventory_item_stock
    SET stock = ${stock}, updated_by = ${actorId}, updated_at = now()
    WHERE tenant_id = ${scope.tenantId}
      AND company_id = ${scope.companyId}
      AND product_id::text = ${productId}
  `);
}

async function lockUnitBalance(
  db: ScopedDatabaseClient,
  scope: PosScope & { businessUnitId: string },
  productId: string,
  actorId: string,
): Promise<number> {
  await db.execute(sql`
    INSERT INTO inventory_stock_balances (
      tenant_id, company_id, business_unit_id, product_id, stock, updated_by, created_at, updated_at
    ) VALUES (${scope.tenantId}, ${scope.companyId}, ${scope.businessUnitId}::uuid, ${productId}::uuid, 0, ${actorId}, now(), now())
    ON CONFLICT (tenant_id, company_id, business_unit_id, product_id) DO NOTHING
  `);
  const result = await db.execute(sql`
    SELECT stock::text
    FROM inventory_stock_balances
    WHERE tenant_id = ${scope.tenantId}
      AND company_id = ${scope.companyId}
      AND business_unit_id = ${scope.businessUnitId}::uuid
      AND product_id = ${productId}::uuid
    FOR UPDATE
  `);
  const stock = Number(result.rows[0]?.stock);
  if (!Number.isFinite(stock) || stock < 0) {
    throw new PosError('INVENTORY_UNIT_STOCK_INVALID', 'Business unit stock is invalid.', 409);
  }
  return normalizeQuantity(stock);
}

async function persistUnitBalance(
  db: ScopedDatabaseClient,
  scope: PosScope & { businessUnitId: string },
  productId: string,
  stock: number,
  actorId: string,
): Promise<void> {
  await db.execute(sql`
    UPDATE inventory_stock_balances
    SET stock = ${stock}, updated_by = ${actorId}, updated_at = now()
    WHERE tenant_id = ${scope.tenantId}
      AND company_id = ${scope.companyId}
      AND business_unit_id = ${scope.businessUnitId}::uuid
      AND product_id = ${productId}::uuid
  `);
}

async function insertMovement(
  db: ScopedDatabaseClient,
  input: StockEffectInput,
  movement: {
    productId: string;
    movementType: 'entry' | 'output' | 'adjustment' | 'pos_sale' | 'pos_reversal';
    quantity: number;
    previousStock: number;
    resultingStock: number;
    previousUnitStock?: number;
    resultingUnitStock?: number;
  },
): Promise<InventoryMovementView> {
  const id = randomUUID();
  await db.execute(sql`
    INSERT INTO inventory_stock_movements (
      id, tenant_id, company_id, product_id, sale_id, business_unit_id, movement_type,
      quantity, previous_stock, resulting_stock, previous_unit_stock, resulting_unit_stock,
      reason, effect_key, created_by, created_at
    ) VALUES (
      ${id}::uuid, ${input.tenantId}, ${input.companyId}, ${movement.productId}::uuid,
      ${input.saleId ?? null}::uuid, ${input.businessUnitId ?? null}::uuid, ${movement.movementType},
      ${movement.quantity}, ${movement.previousStock}, ${movement.resultingStock},
      ${movement.previousUnitStock ?? null}, ${movement.resultingUnitStock ?? null},
      ${input.reason}, ${input.effectKey}, ${input.actorId}, now()
    )
  `);
  return {
    id,
    productId: movement.productId,
    ...(input.businessUnitId ? { businessUnitId: input.businessUnitId } : {}),
    type: movement.movementType === 'entry' ? 'entrada' : movement.movementType === 'output' ? 'saida' : 'ajuste',
    quantity: Math.abs(movement.quantity),
    reason: input.reason,
    reference: input.effectKey,
    previousStock: movement.previousUnitStock ?? movement.previousStock,
    resultingStock: movement.resultingUnitStock ?? movement.resultingStock,
    createdAt: new Date().toISOString(),
  };
}

async function movementByEffect(db: ScopedDatabaseClient, scope: PosScope, effectKey: string): Promise<InventoryMovementView | undefined> {
  const result = await db.execute(sql`
    SELECT id::text, product_id::text AS product_id, business_unit_id::text AS business_unit_id,
      movement_type, quantity::text,
      COALESCE(previous_unit_stock, previous_stock)::text AS previous_stock,
      COALESCE(resulting_unit_stock, resulting_stock)::text AS resulting_stock,
      reason, effect_key, created_at
    FROM inventory_stock_movements
    WHERE tenant_id = ${scope.tenantId}
      AND company_id = ${scope.companyId}
      AND effect_key = ${effectKey}
    LIMIT 1
  `);
  return result.rows[0] ? toMovementView(result.rows[0]) : undefined;
}

async function effectExists(
  db: ScopedDatabaseClient,
  scope: PosScope,
  effectKey: string,
): Promise<boolean> {
  const result = await db.execute(sql`
    SELECT 1
    FROM inventory_stock_movements
    WHERE tenant_id = ${scope.tenantId}
      AND company_id = ${scope.companyId}
      AND effect_key = ${effectKey}
    LIMIT 1
  `);
  return result.rows.length > 0;
}

function finiteNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/** `numeric(14,2)` em texto → centavos (sem float). */
function numericCents(value: unknown): number {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? value.toFixed(2) : '';
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/u.exec(text);
  if (!match) return 0;
  const cents = Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  return match[1] === '-' ? -cents : cents;
}

function normalizeQuantity(value: number): number {
  return Number(value.toFixed(3));
}

function toMovementView(row: Record<string, unknown>): InventoryMovementView {
  const movementType = String(row.movement_type);
  return {
    id: String(row.id),
    productId: String(row.product_id),
    ...(typeof row.business_unit_id === 'string' && row.business_unit_id ? { businessUnitId: row.business_unit_id } : {}),
    type: movementType === 'entry' ? 'entrada' : movementType === 'output' || movementType === 'pos_sale' ? 'saida' : 'ajuste',
    quantity: Math.abs(Number(row.quantity)),
    ...(typeof row.reason === 'string' && row.reason ? { reason: row.reason } : {}),
    ...(typeof row.effect_key === 'string' && row.effect_key ? { reference: row.effect_key } : {}),
    previousStock: Number(row.previous_stock),
    resultingStock: Number(row.resulting_stock),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

function manualReason(type: 'entrada' | 'saida' | 'ajuste'): string {
  if (type === 'entrada') return 'Entrada manual';
  if (type === 'saida') return 'Saída manual';
  return 'Ajuste manual';
}
