import { sql } from 'drizzle-orm';

import { queryRows, textOrNull } from './purchase-db.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { PurchaseScope } from './purchases.types.js';
import type { ReachableParty } from '../parties/party-reach.js';
import type { PartyRole } from '../parties/parties.types.js';

/**
 * F5-C1: leitura dos cadastros que o pedido e a cotação citam (fornecedor, produto, depósito), na transação da
 * operação (RLS: só a empresa da transação aparece; id de outra empresa = inexistente).
 *
 * - Fornecedor: pessoa do cadastro único (F2) com o papel `supplier`, ativa, não apagada nem anonimizada.
 * - Produto: item do catálogo do tipo `produto`, ativo e não apagado (serviço e kit não entram no estoque pela compra).
 * - Depósito: `inventory_locations` da F5-B1 (migração 20261213000200): unidade de negócio e se está ativo.
 */
export type SupplierRef = ReachableParty & { name: string; isSupplier: boolean; active: boolean };
export type ProductRef = { id: string; name: string; unit: string; type: string; active: boolean };
export type LocationRef = { id: string; businessUnitId: string | null; active: boolean };
/** FIX-O7 (P-d): depósito para escolher no pedido (sem saldo nem custo). */
export type LocationOption = { id: string; code: string; name: string; businessUnitId: string | null };

export interface PurchaseReferenceReader<Tx> {
  suppliers(tx: Tx, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, SupplierRef>>;
  products(tx: Tx, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, ProductRef>>;
  location(tx: Tx, scope: PurchaseScope, id: string): Promise<LocationRef | null>;
  /**
   * FIX-O7 (P-d): depósitos ATIVOS da empresa para quem compra, sem unidade primeiro, depois unidade, código e id. `units`:
   * `'all'` (só o dono) ou a lista das unidades da pessoa — SEMPRE a lista para os outros; vazia = só os sem unidade.
   */
  activeLocations(tx: Tx, scope: PurchaseScope, units: readonly string[] | 'all'): Promise<LocationOption[]>;
  /**
   * FIX-O7 (P-d): nome de quem é (ou foi) membro da empresa (vínculo da empresa ou dono/administrador do inquilino), por id.
   * SÓ o nome (dado pessoal mínimo): nunca e-mail, telefone ou documento. Quem não é membro (ou não tem nome) fica de fora.
   */
  memberNames(tx: Tx, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, string>>;
}

function idArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.length > 0 ? values.map((value) => sql`${value}`) : [sql`NULL`], sql`, `)}]::text[]`;
}

export class PostgresPurchaseReferenceReader implements PurchaseReferenceReader<DatabaseTransaction> {
  async suppliers(tx: DatabaseTransaction, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, SupplierRef>> {
    const map = new Map<string, SupplierRef>();
    if (ids.length === 0) return map;
    const rows = await queryRows(tx, sql`
      SELECT p.id::text AS id, p.name, p.roles, p.owner_id, (p.roles @> ARRAY['supplier'::text]) AS is_supplier,
             (p.active AND p.deleted_at IS NULL AND p.anonymized_at IS NULL) AS active
        FROM public.parties AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id::text = ANY(${idArray(ids)})
       ORDER BY p.id`);
    for (const row of rows) {
      map.set(String(row.id), { id: String(row.id), name: String(row.name), isSupplier: row.is_supplier === true, active: row.active === true,
        roles: row.roles as PartyRole[], ownerId: String(row.owner_id ?? '') });
    }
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

  async activeLocations(tx: DatabaseTransaction, scope: PurchaseScope, units: readonly string[] | 'all'): Promise<LocationOption[]> {
    const unitFilter = units === 'all' ? sql``
      : units.length === 0 ? sql` AND l.business_unit_id IS NULL`
        : sql` AND (l.business_unit_id IS NULL OR l.business_unit_id::text = ANY(${idArray(units)}))`;
    const rows = await queryRows(tx, sql`
      SELECT l.id::text AS id, l.code, l.name, l.business_unit_id::text AS business_unit_id
        FROM public.inventory_locations AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.active${unitFilter}
       ORDER BY l.business_unit_id NULLS FIRST, l.code, l.id`);
    return rows.map((row) => ({ id: String(row.id), code: String(row.code), name: String(row.name), businessUnitId: textOrNull(row.business_unit_id) }));
  }

  async memberNames(tx: DatabaseTransaction, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const wanted = [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))];
    if (wanted.length === 0) return map;
    // `lookup_user_by_id` (SECURITY DEFINER da linha de base, EXECUTE para dz23_app): só a coluna `name` sai daqui.
    const rows = await queryRows(tx, sql`
      SELECT ids.id AS user_id, NULLIF(pg_catalog.btrim(u.name), '') AS name
        FROM pg_catalog.unnest(${idArray(wanted)}) AS ids(id)
        CROSS JOIN LATERAL public.lookup_user_by_id(ids.id) AS u
       WHERE EXISTS (SELECT 1 FROM public.company_memberships AS cm
                      WHERE cm.tenant_id = ${scope.tenantId} AND cm.company_id = ${scope.companyId} AND cm.user_id::text = ids.id)
          OR EXISTS (SELECT 1 FROM public.tenant_memberships AS tm
                      WHERE tm.tenant_id = ${scope.tenantId} AND tm.user_id::text = ids.id AND tm.role IN ('tenant_owner', 'tenant_admin'))
       ORDER BY ids.id`);
    for (const row of rows) if (typeof row.name === 'string') map.set(String(row.user_id), row.name);
    return map;
  }
}

/** Cadastros em memória para os testes sem banco. */
export class InMemoryPurchaseReferenceReader implements PurchaseReferenceReader<unknown> {
  private readonly supplierRows = new Map<string, SupplierRef & { scope: string }>();
  private readonly productRows = new Map<string, ProductRef & { scope: string }>();
  private readonly locationRows = new Map<string, LocationRef & { scope: string; code: string; name: string }>();
  private readonly memberRows = new Map<string, string>();

  /** FIX-O7 (P-d): membro da empresa com o nome (só o nome). Chamar de novo troca o nome. */
  addMember(scope: PurchaseScope, member: { id: string; name: string }): this {
    this.memberRows.set(`${key(scope)}\u0000${member.id}`, member.name);
    return this;
  }

  addSupplier(scope: PurchaseScope, supplier: Omit<SupplierRef, 'isSupplier' | 'active'> & Partial<Pick<SupplierRef, 'isSupplier' | 'active'>>): this {
    this.supplierRows.set(supplier.id, { isSupplier: true, active: true, ...supplier, scope: key(scope) });
    return this;
  }

  addProduct(scope: PurchaseScope, product: Omit<ProductRef, 'type' | 'active' | 'unit'> & Partial<Pick<ProductRef, 'type' | 'active' | 'unit'>>): this {
    this.productRows.set(product.id, { type: 'produto', active: true, unit: 'UN', ...product, scope: key(scope) });
    return this;
  }

  addLocation(scope: PurchaseScope, location: Omit<LocationRef, 'active' | 'businessUnitId'> & Partial<Pick<LocationRef, 'active' | 'businessUnitId'> & Pick<LocationOption, 'code' | 'name'>>): this {
    this.locationRows.set(location.id, { active: true, businessUnitId: null, code: 'DEP', name: 'Depósito SINTETICO', ...location, scope: key(scope) });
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
    return { id: row.id, businessUnitId: row.businessUnitId, active: row.active };
  }

  async activeLocations(_tx: unknown, scope: PurchaseScope, units: readonly string[] | 'all'): Promise<LocationOption[]> {
    return [...this.locationRows.values()]
      .filter((row) => row.scope === key(scope) && row.active && (row.businessUnitId === null || units === 'all' || units.includes(row.businessUnitId)))
      .sort((a, b) => (a.businessUnitId === b.businessUnitId ? 0 : a.businessUnitId === null ? -1 : b.businessUnitId === null ? 1 : a.businessUnitId < b.businessUnitId ? -1 : 1)
        || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((row) => ({ id: row.id, code: row.code, name: row.name, businessUnitId: row.businessUnitId }));
  }

  async memberNames(_tx: unknown, scope: PurchaseScope, ids: readonly string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    for (const id of new Set(ids)) {
      const name = this.memberRows.get(`${key(scope)}\u0000${id}`);
      if (name !== undefined) map.set(id, name);
    }
    return map;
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
