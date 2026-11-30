import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';

import { FiscalFocusError } from './fiscal-focus.errors.js';
import { fiscalReceivedProductImports } from './fiscal-focus.schema.js';
import { workspaceRecords } from '../workspace-records/workspace-records.schema.js';

import type { DatabaseService } from '../database/index.js';
import type {
  FiscalImportedProduct,
  FiscalProductImportRepository,
  FiscalProductImportResult,
} from './fiscal-product-import.types.js';
import type { FiscalActorContext } from './fiscal-focus.types.js';

type ImportResultData = Omit<FiscalProductImportResult, 'accessKey' | 'replayed'>;

export class DrizzleFiscalProductImportRepository implements FiscalProductImportRepository {
  constructor(private readonly database: DatabaseService) {}

  async import(
    context: FiscalActorContext,
    accessKey: string,
    products: FiscalImportedProduct[],
    businessUnitId?: string,
  ): Promise<FiscalProductImportResult> {
    const existing = await this.find(context, accessKey, businessUnitId);
    if (existing) return { accessKey, ...(businessUnitId ? { businessUnitId } : {}), ...existing, replayed: true };
    try {
      return await this.database.withTenantScope(context, async (tx) => {
        const rows = await tx.select().from(workspaceRecords).where(and(
          eq(workspaceRecords.tenantId, context.tenantId),
          eq(workspaceRecords.companyId, context.companyId),
          eq(workspaceRecords.resource, 'products'),
          isNull(workspaceRecords.deletedAt),
        )).orderBy(desc(workspaceRecords.updatedAt));
        const bySku = new Map(rows.map((row) => [normalizeSku(row.data), row]));
        const result: ImportResultData = { created: 0, updated: 0, products: [] };
        for (const product of products) {
          const skuKey = product.sku.toLocaleLowerCase('pt-BR');
          const current = bySku.get(skuKey);
          if (current) {
            const previousStock = stockValue(current.data);
            const previousUnitStock = businessUnitId
              ? await lockUnitBalance(tx, context, businessUnitId, current.id)
              : undefined;
            const data = productData(product, current.data as Record<string, unknown>);
            const resultingStock = stockValue(data);
            const resultingUnitStock = businessUnitId && previousUnitStock !== undefined
              ? normalizeQuantity(previousUnitStock + product.quantity)
              : undefined;
            const now = new Date();
            await tx.update(workspaceRecords).set({
              data,
              updatedBy: context.actorId,
              updatedAt: now,
            }).where(and(
              eq(workspaceRecords.id, current.id),
              eq(workspaceRecords.tenantId, context.tenantId),
              eq(workspaceRecords.companyId, context.companyId),
              eq(workspaceRecords.resource, 'products'),
              isNull(workspaceRecords.deletedAt),
            ));
            await insertFiscalStockMovement(tx, {
              ...context,
              ...(businessUnitId ? { businessUnitId } : {}),
            }, accessKey, current.id, product.quantity, previousStock, resultingStock, now, previousUnitStock, resultingUnitStock);
            if (businessUnitId && resultingUnitStock !== undefined) {
              await persistUnitBalance(tx, context, businessUnitId, current.id, resultingUnitStock, now);
            }
            result.updated += 1;
            result.products.push({ id: current.id, sku: product.sku, name: product.name });
            continue;
          }
          const id = randomUUID();
          const data = productData(product, {});
          const previousUnitStock = businessUnitId
            ? await lockUnitBalance(tx, context, businessUnitId, id)
            : undefined;
          const resultingUnitStock = businessUnitId && previousUnitStock !== undefined
            ? normalizeQuantity(previousUnitStock + product.quantity)
            : undefined;
          const now = new Date();
          await tx.insert(workspaceRecords).values({
            id,
            tenantId: context.tenantId,
            companyId: context.companyId,
            resource: 'products',
            data,
            createdBy: context.actorId,
            updatedBy: context.actorId,
            createdAt: now,
            updatedAt: now,
          });
          await insertFiscalStockMovement(tx, {
            ...context,
            ...(businessUnitId ? { businessUnitId } : {}),
          }, accessKey, id, product.quantity, 0, stockValue(data), now, previousUnitStock, resultingUnitStock);
          if (businessUnitId && resultingUnitStock !== undefined) {
            await persistUnitBalance(tx, context, businessUnitId, id, resultingUnitStock, now);
          }
          result.created += 1;
          result.products.push({ id, sku: product.sku, name: product.name });
        }
        await tx.insert(fiscalReceivedProductImports).values({
          id: randomUUID(),
          tenantId: context.tenantId,
          companyId: context.companyId,
          accessKey,
          ...(businessUnitId ? { businessUnitId } : {}),
          providerId: 'focus_nfe',
          result: {
            ...result,
            ...(businessUnitId ? { businessUnitId } : {}),
          },
          createdBy: context.actorId,
          createdAt: new Date(),
        });
        return { accessKey, ...(businessUnitId ? { businessUnitId } : {}), ...result, replayed: false };
      });
    } catch (error) {
      if (databaseErrorCode(error) === '23505') {
        const replay = await this.find(context, accessKey, businessUnitId);
        if (replay) return { accessKey, ...(businessUnitId ? { businessUnitId } : {}), ...replay, replayed: true };
        throw new FiscalFocusError(
          'FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED',
          'This received invoice was already imported for this company.',
          409,
        );
      }
      throw error;
    }
  }

  private async find(context: FiscalActorContext, accessKey: string, businessUnitId?: string): Promise<ImportResultData | undefined> {
    const rows = await this.database.withTenantScope(context, async (tx) => tx.select().from(fiscalReceivedProductImports).where(and(
        eq(fiscalReceivedProductImports.tenantId, context.tenantId),
        eq(fiscalReceivedProductImports.companyId, context.companyId),
        eq(fiscalReceivedProductImports.accessKey, accessKey),
        businessUnitId
          ? eq(fiscalReceivedProductImports.businessUnitId, businessUnitId)
          : isNull(fiscalReceivedProductImports.businessUnitId),
      )));
    return rows[0]?.result;
  }
}

type FiscalImportTransaction = Parameters<Parameters<ReturnType<DatabaseService['getClient']>['transaction']>[0]>[0];

async function insertFiscalStockMovement(
  tx: FiscalImportTransaction,
  context: FiscalActorContext,
  accessKey: string,
  productId: string,
  quantity: number,
  previousStock: number,
  resultingStock: number,
  now: Date,
  previousUnitStock?: number,
  resultingUnitStock?: number,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO inventory_stock_movements (
      id, tenant_id, company_id, product_id, movement_type, quantity,
      previous_stock, resulting_stock, business_unit_id, previous_unit_stock, resulting_unit_stock,
      reason, effect_key, created_by, created_at
    ) VALUES (
      ${randomUUID()}::uuid, ${context.tenantId}, ${context.companyId}, ${productId}::uuid,
      'entry', ${quantity}, ${previousStock}, ${resultingStock},
      ${context.businessUnitId ?? null}::uuid, ${previousUnitStock ?? null}, ${resultingUnitStock ?? null},
      'Entrada por importação de nota fiscal', ${`fiscal-import:${accessKey}`}, ${context.actorId}, ${now}
    )
  `);
}

async function lockUnitBalance(
  tx: FiscalImportTransaction,
  context: FiscalActorContext,
  businessUnitId: string,
  productId: string,
): Promise<number> {
  await tx.execute(sql`
    INSERT INTO inventory_stock_balances (
      tenant_id, company_id, business_unit_id, product_id, stock, updated_by, created_at, updated_at
    ) VALUES (
      ${context.tenantId}, ${context.companyId}, ${businessUnitId}::uuid, ${productId}::uuid, 0, ${context.actorId}, now(), now()
    )
    ON CONFLICT (tenant_id, company_id, business_unit_id, product_id)
    DO NOTHING
  `);
  const result = await tx.execute(sql`
    SELECT stock::text
    FROM inventory_stock_balances
    WHERE tenant_id = ${context.tenantId}
      AND company_id = ${context.companyId}
      AND business_unit_id = ${businessUnitId}::uuid
      AND product_id = ${productId}::uuid
    FOR UPDATE
  `);
  const stock = Number(result.rows[0]?.stock);
  if (!Number.isFinite(stock) || stock < 0) {
    throw new FiscalFocusError('FISCAL_RECEIVED_INVOICE_UNIT_STOCK_INVALID', 'Business unit stock is invalid.', 409);
  }
  return normalizeQuantity(stock);
}

async function persistUnitBalance(
  tx: FiscalImportTransaction,
  context: FiscalActorContext,
  businessUnitId: string,
  productId: string,
  stock: number,
  now: Date,
): Promise<void> {
  await tx.execute(sql`
    UPDATE inventory_stock_balances
    SET stock = ${stock}, updated_by = ${context.actorId}, updated_at = ${now}
    WHERE tenant_id = ${context.tenantId}
      AND company_id = ${context.companyId}
      AND business_unit_id = ${businessUnitId}::uuid
      AND product_id = ${productId}::uuid
  `);
}

function stockValue(data: unknown): number {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 0;
  const value = (data as Record<string, unknown>).stock;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function normalizeQuantity(value: number): number {
  return Number(value.toFixed(3));
}

function normalizeSku(data: unknown): string {
  const sku = data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>).sku
    : undefined;
  return typeof sku === 'string' ? sku.trim().toLocaleLowerCase('pt-BR') : '';
}

function productData(product: FiscalImportedProduct, current: Record<string, unknown>): Record<string, unknown> {
  const currentStock = typeof current.stock === 'number' && Number.isFinite(current.stock) ? current.stock : 0;
  const currentFields = current.skillFields && typeof current.skillFields === 'object' && !Array.isArray(current.skillFields)
    ? current.skillFields as Record<string, unknown>
    : {};
  return {
    ...current,
    name: product.name,
    sku: product.sku,
    category: typeof current.category === 'string' && current.category ? current.category : 'Importado de nota fiscal',
    price: product.unitPrice,
    stock: currentStock + product.quantity,
    active: current.active !== false,
    skillFields: {
      ...currentFields,
      ...(product.ncm ? { ncm: product.ncm } : {}),
      ...(product.cfop ? { cfop: product.cfop } : {}),
      ...(product.unit ? { unidade: product.unit } : {}),
      ...(product.barcode ? { ean: product.barcode } : {}),
    },
  };
}

function databaseErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const value = error as { code?: unknown; cause?: { code?: unknown } };
  return typeof value.code === 'string'
    ? value.code
    : typeof value.cause?.code === 'string' ? value.cause.code : undefined;
}
