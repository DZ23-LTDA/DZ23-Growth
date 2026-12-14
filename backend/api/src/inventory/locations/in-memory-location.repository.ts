import { isInventoryLocationId } from './location.repository.js';
import { InventoryLocationError } from './location.types.js';

import type { InventoryLocationRepository } from './location.repository.js';
import type { InventoryLocationEditable, InventoryLocationNewRow, InventoryLocationRow, InventoryScope } from './location.types.js';

export type InventoryBusinessUnitSeed = InventoryScope & { id: string };

export type InMemoryInventoryLocationOptions = {
  /** Unidades de negócio existentes (a FK composta do banco). */
  businessUnits?: readonly InventoryBusinessUnitSeed[];
  now?: () => Date;
};

const sameScope = (row: InventoryScope, scope: InventoryScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;

/**
 * F5-B1: depósitos em memória, com as mesmas recusas do banco (código único, um padrão de venda por (empresa, unidade),
 * padrão ativo, unidade da empresa, desativar com saldo). O saldo de cada depósito é só um marcador (`setHasStock`):
 * o saldo de verdade é do razão (B2).
 */
export class InMemoryInventoryLocationRepository implements InventoryLocationRepository<unknown> {
  private readonly rows = new Map<string, InventoryLocationRow>();
  private readonly withStock = new Set<string>();
  private readonly units: readonly InventoryBusinessUnitSeed[];
  private readonly now: () => Date;

  constructor(options: InMemoryInventoryLocationOptions = {}) {
    this.units = options.businessUnits ?? [];
    this.now = options.now ?? (() => new Date());
  }

  /** Marca (ou desmarca) que o depósito tem saldo em mãos, reservado ou bloqueado. */
  setHasStock(locationId: string, hasStock: boolean): void {
    if (hasStock) this.withStock.add(locationId.toLowerCase());
    else this.withStock.delete(locationId.toLowerCase());
  }

  async list(_tx: unknown, scope: InventoryScope): Promise<InventoryLocationRow[]> {
    return [...this.rows.values()]
      .filter((row) => sameScope(row, scope))
      .sort((left, right) => compareNullsFirst(left.businessUnitId, right.businessUnitId) || compareText(left.code, right.code) || compareText(left.id, right.id))
      .map((row) => ({ ...row }));
  }

  async find(_tx: unknown, scope: InventoryScope, id: string): Promise<InventoryLocationRow | null> {
    if (!isInventoryLocationId(id)) return null;
    const row = this.rows.get(id.toLowerCase());
    return row && sameScope(row, scope) ? { ...row } : null;
  }

  async insert(_tx: unknown, scope: InventoryScope, id: string, values: InventoryLocationNewRow, actorId: string): Promise<InventoryLocationRow> {
    const key = id.toLowerCase();
    if (this.rows.has(key)) throw Object.assign(new Error('duplicate key value violates unique constraint "inventory_locations_pkey"'), { code: '23505', constraint: 'inventory_locations_pkey' });
    if (values.businessUnitId !== null && !(await this.businessUnitExists(undefined, scope, values.businessUnitId))) {
      throw new InventoryLocationError('INVENTORY_LOCATION_BUSINESS_UNIT_NOT_FOUND');
    }
    const siblings = await this.list(undefined, scope);
    if (siblings.some((row) => row.code === values.code)) throw new InventoryLocationError('INVENTORY_LOCATION_CODE_DUPLICATE');
    this.assertDefault(siblings, key, values.businessUnitId, values.isDefaultForSales, values.active);
    const stamp = this.now().toISOString();
    const row: InventoryLocationRow = {
      id: key, tenantId: scope.tenantId, companyId: scope.companyId, businessUnitId: values.businessUnitId, code: values.code, name: values.name,
      isDefaultForSales: values.isDefaultForSales, active: values.active, createRequestSha256: values.createRequestSha256, legacySource: null,
      createdAt: stamp, updatedAt: stamp, createdBy: actorId, updatedBy: actorId,
    };
    this.rows.set(key, row);
    return { ...row };
  }

  async update(_tx: unknown, scope: InventoryScope, id: string, values: Partial<InventoryLocationEditable>, actorId: string): Promise<InventoryLocationRow> {
    const before = await this.find(undefined, scope, id);
    if (!before) throw new InventoryLocationError('INVENTORY_LOCATION_NOT_FOUND');
    const after: InventoryLocationRow = {
      ...before,
      ...(values.name === undefined ? {} : { name: values.name }),
      ...(values.active === undefined ? {} : { active: values.active }),
      ...(values.isDefaultForSales === undefined ? {} : { isDefaultForSales: values.isDefaultForSales }),
      updatedAt: this.now().toISOString(),
      updatedBy: actorId,
    };
    if (before.active && !after.active && this.withStock.has(before.id)) throw new InventoryLocationError('INVENTORY_LOCATION_HAS_STOCK');
    this.assertDefault(await this.list(undefined, scope), before.id, after.businessUnitId, after.isDefaultForSales, after.active);
    this.rows.set(before.id, after);
    return { ...after };
  }

  async businessUnitExists(_tx: unknown, scope: InventoryScope, businessUnitId: string): Promise<boolean> {
    if (!isInventoryLocationId(businessUnitId)) return false;
    return this.units.some((unit) => sameScope(unit, scope) && unit.id.toLowerCase() === businessUnitId.toLowerCase());
  }

  async hasStock(_tx: unknown, _scope: InventoryScope, locationId: string): Promise<boolean> {
    return this.withStock.has(locationId.toLowerCase());
  }

  private assertDefault(siblings: InventoryLocationRow[], id: string, unit: string | null, isDefault: boolean, active: boolean): void {
    if (!isDefault) return;
    if (!active) throw new InventoryLocationError('INVENTORY_LOCATION_DEFAULT_INACTIVE');
    if (siblings.some((row) => row.id !== id && row.isDefaultForSales && row.businessUnitId === unit)) {
      throw new InventoryLocationError('INVENTORY_LOCATION_DEFAULT_EXISTS');
    }
  }
}

function compareNullsFirst(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return compareText(left, right);
}

/** Comparação por código (como o `ORDER BY` de texto em C/ASCII para os códigos permitidos). */
function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}
