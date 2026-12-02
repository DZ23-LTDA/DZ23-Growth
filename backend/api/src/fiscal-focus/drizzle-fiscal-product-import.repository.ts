import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';

import { postgresCatalogBackend } from '../catalog/catalog.service.js';
import { CatalogFiscalProductImportRepository, databaseErrorCode } from './catalog-fiscal-product-import.repository.js';
import { FiscalFocusError } from './fiscal-focus.errors.js';
import { fiscalReceivedProductImports } from './fiscal-focus.schema.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { CatalogScope } from '../catalog/catalog.types.js';
import type {
  FiscalImportAuditWriter,
  FiscalImportLedger,
  FiscalImportLedgerRecord,
  FiscalStockEntries,
} from './catalog-fiscal-product-import.repository.js';
import type { FiscalActorContext } from './fiscal-focus.types.js';

/**
 * F2-I2: importação da NF-e recebida no Postgres — catálogo novo (`catalog_items`, RLS da empresa),
 * registro da chave em `fiscal_received_product_imports` e entrada de estoque em
 * `inventory_stock_movements` / `inventory_stock_balances`, tudo numa transação com a trilha.
 * Não lê nem grava o recurso antigo de produtos (registros genéricos da empresa).
 */
export class DrizzleFiscalProductImportRepository extends CatalogFiscalProductImportRepository<DatabaseTransaction> {
  constructor(database: DatabaseService, audit: FiscalImportAuditWriter<DatabaseTransaction>) {
    super({
      backend: postgresCatalogBackend(database),
      ledger: new PostgresFiscalImportLedger(database),
      stock: postgresFiscalStockEntries,
      audit,
    });
  }
}

export class PostgresFiscalImportLedger implements FiscalImportLedger<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  async find(scope: CatalogScope, accessKey: string): Promise<FiscalImportLedgerRecord | undefined> {
    const rows = await this.database.withTenantScope(scope, async (tx) => tx.select().from(fiscalReceivedProductImports).where(and(
      eq(fiscalReceivedProductImports.tenantId, scope.tenantId),
      eq(fiscalReceivedProductImports.companyId, scope.companyId),
      eq(fiscalReceivedProductImports.accessKey, accessKey),
    )).limit(1));
    const row = rows[0];
    if (!row) return undefined;
    return { ...row.result, ...(row.businessUnitId ? { businessUnitId: row.businessUnitId } : {}) };
  }

  async save(tx: DatabaseTransaction, scope: CatalogScope, accessKey: string, actorId: string, record: FiscalImportLedgerRecord): Promise<void> {
    await tx.insert(fiscalReceivedProductImports).values({
      id: randomUUID(),
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      accessKey,
      ...(record.businessUnitId ? { businessUnitId: record.businessUnitId } : {}),
      providerId: 'focus_nfe',
      result: record,
      createdBy: actorId,
      createdAt: new Date(),
    });
  }

  isDuplicate(error: unknown): boolean {
    return databaseErrorCode(error) === '23505';
  }
}

/**
 * Entrada de estoque da nota. O catálogo não guarda saldo (estoque é da F5): o saldo anterior geral
 * é o resultado do último movimento do item; o da unidade, o saldo travado da unidade.
 */
export const postgresFiscalStockEntries: FiscalStockEntries<DatabaseTransaction> = {
  async record(tx, context, entry) {
    const previousStock = await lastResultingStock(tx, context, entry.productId);
    const resultingStock = normalizeQuantity(previousStock + entry.quantity);
    const previousUnitStock = entry.businessUnitId ? await lockUnitBalance(tx, context, entry.businessUnitId, entry.productId) : undefined;
    const resultingUnitStock = previousUnitStock !== undefined ? normalizeQuantity(previousUnitStock + entry.quantity) : undefined;
    const now = new Date();
    await tx.execute(sql`
      INSERT INTO inventory_stock_movements (
        id, tenant_id, company_id, product_id, movement_type, quantity,
        previous_stock, resulting_stock, business_unit_id, previous_unit_stock, resulting_unit_stock,
        reason, effect_key, created_by, created_at
      ) VALUES (
        ${randomUUID()}::uuid, ${context.tenantId}, ${context.companyId}, ${entry.productId}::uuid,
        'entry', ${entry.quantity}, ${previousStock}, ${resultingStock},
        ${entry.businessUnitId ?? null}::uuid, ${previousUnitStock ?? null}, ${resultingUnitStock ?? null},
        'Entrada por importação de nota fiscal', ${`fiscal-import:${entry.accessKey}`}, ${context.actorId}, ${now}
      )
    `);
    if (entry.businessUnitId && resultingUnitStock !== undefined) {
      await tx.execute(sql`
        UPDATE inventory_stock_balances
        SET stock = ${resultingUnitStock}, updated_by = ${context.actorId}, updated_at = ${now}
        WHERE tenant_id = ${context.tenantId} AND company_id = ${context.companyId}
          AND business_unit_id = ${entry.businessUnitId}::uuid AND product_id = ${entry.productId}::uuid
      `);
    }
  },
};

async function lastResultingStock(tx: DatabaseTransaction, context: FiscalActorContext, productId: string): Promise<number> {
  const result = await tx.execute(sql`
    SELECT resulting_stock::text AS stock
    FROM inventory_stock_movements
    WHERE tenant_id = ${context.tenantId} AND company_id = ${context.companyId} AND product_id = ${productId}::uuid
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `);
  const stock = Number((result.rows[0] as { stock?: unknown } | undefined)?.stock ?? 0);
  return Number.isFinite(stock) && stock >= 0 ? normalizeQuantity(stock) : 0;
}

async function lockUnitBalance(tx: DatabaseTransaction, context: FiscalActorContext, businessUnitId: string, productId: string): Promise<number> {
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
  const stock = Number((result.rows[0] as { stock?: unknown } | undefined)?.stock);
  if (!Number.isFinite(stock) || stock < 0) {
    throw new FiscalFocusError('FISCAL_RECEIVED_INVOICE_UNIT_STOCK_INVALID', 'Business unit stock is invalid.', 409);
  }
  return normalizeQuantity(stock);
}

function normalizeQuantity(value: number): number {
  return Number(value.toFixed(3));
}
