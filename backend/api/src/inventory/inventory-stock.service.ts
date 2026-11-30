import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';

import { PosError } from '../pos/pos.errors.js';

import type { DatabaseClient, DatabaseTransaction } from '../database/connection/client.js';
import type { DatabaseService } from '../database/index.js';
import type { PosSaleItem, PosScope } from '../pos/pos.types.js';

export type ProductStockRow = {
  id: string;
  data: Record<string, unknown>;
};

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

export class InventoryStockService {
  constructor(private readonly database?: DatabaseService) {}

  async decrementForPosSale(input: StockEffectInput): Promise<PosInventoryEffect> {
    if (await effectExists(input.db, input, input.effectKey)) return { items: [], lowStockProductIds: [] };
    const items = consolidateItems(input.items);
    const preview = await loadProducts(input.db, input, items.map((item) => item.productId));
    const plannedIds = new Set(items.map((item) => item.productId));
    for (const item of items) for (const component of kitComponents(preview.get(item.productId)?.data)) plannedIds.add(component.productId);
    const products = await lockProducts(input.db, input, [...plannedIds]);
    const stockItems = expandInventoryStockItems(products, items);
    const lowStockProductIds: string[] = [];

    for (const item of stockItems) {
      const product = requiredProduct(products, item.productId);
      if (product.data.catalogType === 'service') continue;
      const previousStock = stockValue(product);
      if (previousStock < item.quantity) {
        throw new PosError(
          'POS_INSUFFICIENT_STOCK',
          `Insufficient stock for product ${product.id}.`,
          409,
        );
      }
      const resultingStock = normalizeQuantity(previousStock - item.quantity);
      const minimumStock = minimumStockValue(product);
      if (crossesMinimumStock(previousStock, resultingStock, minimumStock)) {
        lowStockProductIds.push(product.id);
      }
      await persistStock(input.db, input, product.id, resultingStock);
      await insertMovement(input.db, input, {
        productId: product.id,
        movementType: 'pos_sale',
        quantity: -item.quantity,
        previousStock,
        resultingStock,
      });
    }
    return { items: stockItems, lowStockProductIds: [...new Set(lowStockProductIds)] };
  }

  async reversePosSale(input: StockEffectInput & { originalEffectKey: string }): Promise<void> {
    if (await effectExists(input.db, input, input.effectKey)) return;
    if (!await effectExists(input.db, input, input.originalEffectKey)) return;
    const items = consolidateItems(input.items);
    const products = await lockProducts(input.db, input, items.map((item) => item.productId));

    for (const item of items) {
      const product = requiredProduct(products, item.productId);
      if (product.data.catalogType === 'service') continue;
      const previousStock = stockValue(product);
      const resultingStock = normalizeQuantity(previousStock + item.quantity);
      await persistStock(input.db, input, product.id, resultingStock);
      await insertMovement(input.db, input, {
        productId: product.id,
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

      const products = await lockProducts(db, input, [input.productId]);
      const product = requiredProduct(products, input.productId);
      if (product.data.catalogType === 'service') {
        throw new PosError('INVENTORY_SERVICE_ITEM_UNSUPPORTED', 'Services do not have physical stock.', 409);
      }
      const previousStock = stockValue(product);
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
      await persistStock(db, input, product.id, resultingStock);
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

export function expandInventoryStockItems(products: Map<string, ProductStockRow>, saleItems: PosSaleItem[]): PosSaleItem[] {
  const expanded: PosSaleItem[] = [];
  for (const item of saleItems) {
    const product = requiredProduct(products, item.productId);
    assertCatalogIdentity(product, item);
    const components = kitComponents(product.data);
    if (product.data.retailKind !== 'kit') { expanded.push(item); continue; }
    if (components.length === 0) throw new PosError('POS_KIT_COMPONENTS_REQUIRED', `Kit ${product.id} has no components.`, 409);
    for (const component of components) {
      const componentProduct = requiredProduct(products, component.productId);
      if (componentProduct.data.catalogType === 'service' || componentProduct.data.retailKind === 'kit') throw new PosError('POS_KIT_COMPONENT_INVALID', `Kit ${product.id} contains an invalid component.`, 409);
      expanded.push({ productId: component.productId, name: String(componentProduct.data.name ?? component.productId), unitPrice: finiteNumber(componentProduct.data.price) ?? 0, quantity: normalizeQuantity(item.quantity * component.quantity) });
    }
  }
  return consolidateItems(expanded);
}

function kitComponents(data: Record<string, unknown> | undefined): Array<{ productId: string; quantity: number }> {
  if (!data || data.retailKind !== 'kit' || !Array.isArray(data.kitItems)) return [];
  return data.kitItems.flatMap((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const item = value as Record<string, unknown>;
    const quantity = finiteNumber(item.quantity);
    return typeof item.productId === 'string' && quantity !== undefined && quantity > 0 ? [{ productId: item.productId, quantity }] : [];
  });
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

async function lockProducts(
  db: ScopedDatabaseClient,
  scope: PosScope,
  productIds: string[],
): Promise<Map<string, ProductStockRow>> {
  if (productIds.length === 0) return new Map();
  const result = await db.execute(sql`
    SELECT id, data
    FROM workspace_records
    WHERE tenant_id = ${scope.tenantId}
      AND company_id = ${scope.companyId}
      AND resource = 'products'
      AND deleted_at IS NULL
      AND id::text IN (${sql.join(productIds.map((id) => sql`${id}`), sql`, `)})
    ORDER BY id
    FOR UPDATE
  `);
  return new Map((result.rows as ProductStockRow[]).map((row) => [row.id, row]));
}

async function loadProducts(db: ScopedDatabaseClient, scope: PosScope, productIds: string[]): Promise<Map<string, ProductStockRow>> {
  if (productIds.length === 0) return new Map();
  const result = await db.execute(sql`
    SELECT id, data FROM workspace_records
    WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
      AND resource = 'products' AND deleted_at IS NULL
      AND id::text IN (${sql.join(productIds.map((id) => sql`${id}`), sql`, `)})
  `);
  return new Map((result.rows as ProductStockRow[]).map((row) => [row.id, row]));
}

function requiredProduct(products: Map<string, ProductStockRow>, productId: string): ProductStockRow {
  const product = products.get(productId);
  if (!product) throw new PosError('POS_PRODUCT_NOT_FOUND', `Product ${productId} was not found.`, 404);
  return product;
}

function assertCatalogIdentity(product: ProductStockRow, item: PosSaleItem): void {
  const price = effectiveCatalogPrice(product.data, new Date());
  if (price === undefined || Math.abs(price - item.unitPrice) > 0.01) {
    throw new PosError('POS_PRODUCT_PRICE_MISMATCH', `Product ${product.id} price changed. Refresh the cart.`, 409);
  }
}

export function effectiveCatalogPrice(product: Record<string, unknown>, now: Date): number | undefined {
  const regular = finiteNumber(product.price);
  const promotion = product.promotion;
  if (!promotion || typeof promotion !== 'object' || Array.isArray(promotion)) return regular;
  const data = promotion as Record<string, unknown>;
  if (data.status !== 'ativa') return regular;
  const startsAt = typeof data.startsAt === 'string' ? Date.parse(data.startsAt) : Number.NaN;
  const endsAt = typeof data.endsAt === 'string' ? Date.parse(data.endsAt) : Number.NaN;
  const promotional = finiteNumber(data.price);
  return Number.isFinite(startsAt) && Number.isFinite(endsAt) && now.getTime() >= startsAt && now.getTime() < endsAt && promotional !== undefined ? promotional : regular;
}

function stockValue(product: ProductStockRow): number {
  const stock = finiteNumber(product.data.stock);
  if (stock === undefined || stock < 0) {
    throw new PosError('POS_PRODUCT_STOCK_INVALID', `Product ${product.id} has invalid stock.`, 409);
  }
  return normalizeQuantity(stock);
}

function minimumStockValue(product: ProductStockRow): number | undefined {
  const minimum = finiteNumber(product.data.minStock ?? product.data.minimumStock);
  return minimum !== undefined && minimum > 0 ? normalizeQuantity(minimum) : undefined;
}

export function crossesMinimumStock(previousStock: number, resultingStock: number, minimumStock: number | undefined): boolean {
  return minimumStock !== undefined && minimumStock > 0 && previousStock > minimumStock && resultingStock <= minimumStock;
}

async function persistStock(db: ScopedDatabaseClient, scope: PosScope, productId: string, stock: number): Promise<void> {
  await db.execute(sql`
    UPDATE workspace_records
    SET data = jsonb_set(data, '{stock}', to_jsonb(${stock}::numeric), true),
        updated_at = now()
    WHERE id::text = ${productId}
      AND tenant_id = ${scope.tenantId}
      AND company_id = ${scope.companyId}
      AND resource = 'products'
      AND deleted_at IS NULL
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
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : undefined;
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
