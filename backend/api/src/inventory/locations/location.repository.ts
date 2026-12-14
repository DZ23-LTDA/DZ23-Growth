import { sql } from 'drizzle-orm';

import { InventoryLocationError } from './location.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { InventoryLocationEditable, InventoryLocationNewRow, InventoryLocationRow, InventoryScope } from './location.types.js';

/**
 * F5-B1: gravação dos depósitos (`public.inventory_locations`, migração 20261213000200). Leituras e escritas rodam na
 * transação de quem chama, já no escopo da empresa (`withTenantScope`, dz23_app com RLS). O banco confere de novo o que
 * o serviço confere: código único e no formato, um padrão de venda por (empresa, unidade) — índice parcial com NULLS NOT
 * DISTINCT —, padrão sempre ativo, unidade da mesma empresa (FK composta) e, no gatilho, código e chaves imutáveis,
 * unidade imutável depois do 1º movimento e desativar com saldo recusado.
 */
export interface InventoryLocationRepository<Tx> {
  /** ORDER BY business_unit_id NULLS FIRST, code (ordem binária, igual em qualquer collation), id. */
  list(tx: Tx, scope: InventoryScope): Promise<InventoryLocationRow[]>;
  find(tx: Tx, scope: InventoryScope, id: string): Promise<InventoryLocationRow | null>;
  insert(tx: Tx, scope: InventoryScope, id: string, values: InventoryLocationNewRow, actorId: string): Promise<InventoryLocationRow>;
  update(tx: Tx, scope: InventoryScope, id: string, values: Partial<InventoryLocationEditable>, actorId: string): Promise<InventoryLocationRow>;
  /** A unidade existe nesta empresa (visível na transação da empresa). */
  businessUnitExists(tx: Tx, scope: InventoryScope, businessUnitId: string): Promise<boolean>;
  /** Algum saldo do depósito com em mãos, reservado ou bloqueado acima de zero. */
  hasStock(tx: Tx, scope: InventoryScope, locationId: string): Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isInventoryLocationId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

const COLUMNS: Record<keyof InventoryLocationEditable, string> = {
  name: 'name',
  active: 'active',
  isDefaultForSales: 'is_default_for_sales',
};

const SELECT = sql`SELECT id::text AS id, tenant_id, company_id, business_unit_id::text AS business_unit_id, code, name, is_default_for_sales, active,
  create_request_sha256, legacy_source, created_at, updated_at, created_by, updated_by FROM public.inventory_locations`;

type DbRow = {
  id: string; tenant_id: string; company_id: string; business_unit_id: string | null; code: string; name: string; is_default_for_sales: boolean;
  active: boolean; create_request_sha256: string | null; legacy_source: string | null; created_at: Date | string; updated_at: Date | string;
  created_by: string; updated_by: string | null;
};

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();

function toRow(row: DbRow): InventoryLocationRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, businessUnitId: row.business_unit_id, code: row.code, name: row.name,
    isDefaultForSales: row.is_default_for_sales, active: row.active, createRequestSha256: row.create_request_sha256, legacySource: row.legacy_source,
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), createdBy: row.created_by, updatedBy: row.updated_by,
  };
}

export class PostgresInventoryLocationRepository implements InventoryLocationRepository<DatabaseTransaction> {
  async list(tx: DatabaseTransaction, scope: InventoryScope): Promise<InventoryLocationRow[]> {
    const result = await tx.execute(sql`${SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
      ORDER BY business_unit_id NULLS FIRST, code COLLATE "C", id`);
    return (result.rows as DbRow[]).map(toRow);
  }

  async find(tx: DatabaseTransaction, scope: InventoryScope, id: string): Promise<InventoryLocationRow | null> {
    if (!isInventoryLocationId(id)) return null;
    const result = await tx.execute(sql`${SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id.toLowerCase()}::uuid`);
    const row = result.rows[0] as DbRow | undefined;
    return row ? toRow(row) : null;
  }

  async insert(tx: DatabaseTransaction, scope: InventoryScope, id: string, values: InventoryLocationNewRow, actorId: string): Promise<InventoryLocationRow> {
    await tx.execute(sql`
      INSERT INTO public.inventory_locations (id, tenant_id, company_id, business_unit_id, code, name, is_default_for_sales, active,
        create_request_sha256, created_by, updated_by)
      VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${values.businessUnitId}::uuid, ${values.code}, ${values.name},
        ${values.isDefaultForSales}, ${values.active}, ${values.createRequestSha256}, ${actorId}, ${actorId})`);
    const row = await this.find(tx, scope, id);
    if (!row) throw new Error('INVENTORY_LOCATION_INSERT_NOT_VISIBLE');
    return row;
  }

  async update(tx: DatabaseTransaction, scope: InventoryScope, id: string, values: Partial<InventoryLocationEditable>, actorId: string): Promise<InventoryLocationRow> {
    const assignments: SQL[] = [];
    for (const [field, column] of Object.entries(COLUMNS) as Array<[keyof InventoryLocationEditable, string]>) {
      if (values[field] === undefined) continue;
      assignments.push(sql`${sql.identifier(column)} = ${values[field]}`);
    }
    assignments.push(sql`updated_by = ${actorId}`);
    // F5-B2 (auditoria das ondas 0+1): trava a linha ANTES de decidir. O razão trava o depósito FOR SHARE em todo movimento;
    // com o FOR UPDATE aqui, ou a desativação espera o movimento terminar (e vê o saldo dele, recusando), ou o movimento espera
    // a desativação (e vê o depósito inativo, recusando). Sem esta trava, a conferência de saldo da desativação corria com a
    // primeira entrada.
    const locked = await tx.execute(sql`
      SELECT id::text AS id FROM public.inventory_locations
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
       FOR UPDATE`);
    if (locked.rows.length === 0) throw new InventoryLocationError('INVENTORY_LOCATION_NOT_FOUND');
    if (values.active === false && await this.hasStock(tx, scope, id)) throw new InventoryLocationError('INVENTORY_LOCATION_HAS_STOCK');
    const result = await tx.execute(sql`
      UPDATE public.inventory_locations SET ${sql.join(assignments, sql`, `)}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
      RETURNING id::text AS id`);
    if (result.rows.length === 0) throw new InventoryLocationError('INVENTORY_LOCATION_NOT_FOUND');
    const row = await this.find(tx, scope, id);
    if (!row) throw new InventoryLocationError('INVENTORY_LOCATION_NOT_FOUND');
    return row;
  }

  async businessUnitExists(tx: DatabaseTransaction, scope: InventoryScope, businessUnitId: string): Promise<boolean> {
    if (!isInventoryLocationId(businessUnitId)) return false;
    const result = await tx.execute(sql`
      SELECT 1 FROM public.business_units
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${businessUnitId.toLowerCase()}::uuid`);
    return result.rows.length > 0;
  }

  async hasStock(tx: DatabaseTransaction, scope: InventoryScope, locationId: string): Promise<boolean> {
    const result = await tx.execute(sql`
      SELECT 1 FROM public.inventory_location_balances
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND location_id = ${locationId}::uuid
         AND (on_hand > 0 OR reserved > 0 OR blocked > 0)
       LIMIT 1`);
    return result.rows.length > 0;
  }
}

type PgErrorLike = { code?: string; constraint?: string; hint?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const CONSTRAINT_ERRORS: Record<string, InventoryLocationError['code']> = {
  inventory_locations_code_key: 'INVENTORY_LOCATION_CODE_DUPLICATE',
  inventory_locations_default_for_sales_key: 'INVENTORY_LOCATION_DEFAULT_EXISTS',
  inventory_locations_default_active_check: 'INVENTORY_LOCATION_DEFAULT_INACTIVE',
  inventory_locations_business_unit_fkey: 'INVENTORY_LOCATION_BUSINESS_UNIT_NOT_FOUND',
  inventory_locations_code_check: 'INVENTORY_LOCATION_INVALID',
  inventory_locations_name_check: 'INVENTORY_LOCATION_INVALID',
};

const HINT_ERRORS: Record<string, InventoryLocationError['code']> = {
  DZ23_INVENTORY_LOCATION_HAS_STOCK: 'INVENTORY_LOCATION_HAS_STOCK',
  DZ23_INVENTORY_LOCATION_UNIT_LOCKED: 'INVENTORY_LOCATION_UNIT_LOCKED',
  DZ23_INVENTORY_LOCATION_KEY_IMMUTABLE: 'INVENTORY_LOCATION_KEY_IMMUTABLE',
};

/** Recusa do banco → erro do domínio (código estável); o resto passa como veio. */
export function translateInventoryLocationError(error: unknown): unknown {
  if (error instanceof InventoryLocationError) return error;
  const failure = pgError(error);
  if (!failure) return error;
  if (failure.constraint && CONSTRAINT_ERRORS[failure.constraint]) return new InventoryLocationError(CONSTRAINT_ERRORS[failure.constraint]!);
  if (failure.hint && HINT_ERRORS[failure.hint]) return new InventoryLocationError(HINT_ERRORS[failure.hint]!);
  if (failure.code === '23514' && failure.constraint?.startsWith('inventory_locations_')) return new InventoryLocationError('INVENTORY_LOCATION_INVALID');
  // Junção F5 onda 2 (baixo da B1): impasse (40P01) ou falha de serialização (40001) → 409 para refazer, nunca 500.
  if (failure.code === '40P01' || failure.code === '40001') return new InventoryLocationError('INVENTORY_LOCATION_CONCURRENT_UPDATE');
  return error;
}
