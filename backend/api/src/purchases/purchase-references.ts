import { sql } from 'drizzle-orm';

import { queryRows, textOrNull } from './purchase-db.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { PurchaseScope } from './purchases.types.js';

/**
 * F5-C1: leitura dos cadastros que o pedido e a cotação citam (fornecedor, produto, depósito), na transação da
 * operação (RLS: só a empresa da transação aparece; id de outra empresa = inexistente).
 *
 * - Fornecedor: pessoa do cadastro único (F2) com o papel `supplier`, ativa, não apagada nem anonimizada.
 * - Produto: item do catálogo do tipo `produto`, ativo e não apagado (serviço e kit não entram no estoque pela compra).
 * - Depósito: `inventory_locations` da F5-B1 (migração 20261213000200): unidade de negócio e se está ativo.
 */
export type SupplierRef = { id: string; name: string; isSupplier: boolean; active: boolean };
export type ProductRef = { id: string; name: string; unit: string; type: string; active: boolean };
export type LocationRef = { id: string; businessUnitId: string | null; active: boolean };

export interface PurchaseReferenceReader<Tx> {
  suppliers(tx: Tx, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, SupplierRef>>;
  products(tx: Tx, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, ProductRef>>;
  location(tx: Tx, scope: PurchaseScope, id: string): Promise<LocationRef | null>;
}

function idArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.length > 0 ? values.map((value) => sql`${value}`) : [sql`NULL`], sql`, `)}]::text[]`;
}

export class PostgresPurchaseReferenceReader implements PurchaseReferenceReader<DatabaseTransaction> {
  async suppliers(tx: DatabaseTransaction, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, SupplierRef>> {
    const map = new Map<string, SupplierRef>();
    if (ids.length === 0) return map;
    const rows = await queryRows(tx, sql`
      SELECT p.id::text AS id, p.name, (p.roles @> ARRAY['supplier'::text]) AS is_supplier,
             (p.active AND p.deleted_at IS NULL AND p.anonymized_at IS NULL) AS active
        FROM public.parties AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id::text = ANY(${idArray(ids)})
       ORDER BY p.id`);
    for (const row of rows) map.set(String(row.id), { id: String(row.id), name: String(row.name), isSupplier: row.is_supplier === true, active: row.active === true });
    return map;
  }

  async products(tx: DatabaseTransaction, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, ProductRef>> {
    const map = new Map<string, ProductRef>();
    if (ids.length === 0) return map;
    const rows = await queryRows(tx, sql`
      SELECT c.id::text AS id, c.name, c.unit, c.type, (c.active AND c.deleted_at IS NULL) AS active
        FROM public.catalog_items AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id::text = ANY(${idArray(ids)})
       ORDER BY c.id`);
    for (const row of rows) {
      map.set(String(row.id), { id: String(row.id), name: String(row.name), unit: String(row.unit), type: String(row.type), active: row.active === true });
    }
    return map;
  }

  async location(tx: DatabaseTransaction, scope: PurchaseScope, id: string): Promise<LocationRef | null> {
    const rows = await queryRows(tx, sql`
      SELECT l.id::text AS id, l.business_unit_id::text AS business_unit_id, l.active
        FROM public.inventory_locations AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.id = ${id}::uuid`);
    const row = rows[0];
    return row ? { id: String(row.id), businessUnitId: textOrNull(row.business_unit_id), active: row.active === true } : null;
  }
}

/** Cadastros em memória para os testes sem banco. */
export class InMemoryPurchaseReferenceReader implements PurchaseReferenceReader<unknown> {
  private readonly supplierRows = new Map<string, SupplierRef & { scope: string }>();
  private readonly productRows = new Map<string, ProductRef & { scope: string }>();
  private readonly locationRows = new Map<string, LocationRef & { scope: string }>();

  addSupplier(scope: PurchaseScope, supplier: Omit<SupplierRef, 'isSupplier' | 'active'> & Partial<Pick<SupplierRef, 'isSupplier' | 'active'>>): this {
    this.supplierRows.set(supplier.id, { isSupplier: true, active: true, ...supplier, scope: key(scope) });
    return this;
  }

  addProduct(scope: PurchaseScope, product: Omit<ProductRef, 'type' | 'active' | 'unit'> & Partial<Pick<ProductRef, 'type' | 'active' | 'unit'>>): this {
    this.productRows.set(product.id, { type: 'produto', active: true, unit: 'UN', ...product, scope: key(scope) });
    return this;
  }

  addLocation(scope: PurchaseScope, location: Omit<LocationRef, 'active' | 'businessUnitId'> & Partial<Pick<LocationRef, 'active' | 'businessUnitId'>>): this {
    this.locationRows.set(location.id, { active: true, businessUnitId: null, ...location, scope: key(scope) });
    return this;
  }

  async suppliers(_tx: unknown, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, SupplierRef>> {
    return pick(this.supplierRows, scope, ids);
  }

  async products(_tx: unknown, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, ProductRef>> {
    return pick(this.productRows, scope, ids);
  }

  async location(_tx: unknown, scope: PurchaseScope, id: string): Promise<LocationRef | null> {
    const row = this.locationRows.get(id);
    if (!row || row.scope !== key(scope)) return null;
    const { scope: _scope, ...rest } = row;
    return rest;
  }
}

const key = (scope: PurchaseScope) => `${scope.tenantId}\u0000${scope.companyId}`;

function pick<T extends { scope: string }>(rows: Map<string, T>, scope: PurchaseScope, ids: readonly string[]): Map<string, Omit<T, 'scope'>> {
  const map = new Map<string, Omit<T, 'scope'>>();
  for (const id of ids) {
    const row = rows.get(id);
    if (row && row.scope === key(scope)) {
      const { scope: _scope, ...rest } = row;
      map.set(id, rest);
    }
  }
  return map;
}
