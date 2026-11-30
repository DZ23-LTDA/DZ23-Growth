import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import type { DatabaseService } from '../database/index.js';
import { businessUnitMemberships, businessUnits } from './business-unit.schema.js';
import type { BusinessUnit, BusinessUnitScope, CreateBusinessUnitInput } from './business-unit.types.js';

export interface BusinessUnitRepository {
  list(scope: BusinessUnitScope): Promise<BusinessUnit[]>;
  find(scope: BusinessUnitScope, id: string): Promise<BusinessUnit | undefined>;
  create(input: CreateBusinessUnitInput): Promise<BusinessUnit>;
}

export class DrizzleBusinessUnitRepository implements BusinessUnitRepository {
  constructor(private readonly database: DatabaseService, private readonly now: () => Date = () => new Date()) {}

  async list(scope: BusinessUnitScope): Promise<BusinessUnit[]> {
    return this.database.withTenantScope(scope, async (tx) => (await tx.select().from(businessUnits)
      .where(and(eq(businessUnits.tenantId, scope.tenantId), eq(businessUnits.companyId, scope.companyId), eq(businessUnits.status, 'ACTIVE')))
      .orderBy(asc(businessUnits.name))).map(fromRow));
  }

  async find(scope: BusinessUnitScope, id: string): Promise<BusinessUnit | undefined> {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx.select().from(businessUnits).where(and(eq(businessUnits.id, id), eq(businessUnits.tenantId, scope.tenantId), eq(businessUnits.companyId, scope.companyId))).limit(1);
      return rows[0] ? fromRow(rows[0]) : undefined;
    });
  }

  async create(input: CreateBusinessUnitInput): Promise<BusinessUnit> {
    return this.database.withTenantScope(input, async (tx) => {
      const existing = await tx.select().from(businessUnits).where(and(eq(businessUnits.tenantId, input.tenantId), eq(businessUnits.companyId, input.companyId), eq(businessUnits.code, input.code))).limit(1).for('update');
      if (existing[0]) return fromRow(existing[0]);
      const now = this.now();
      const unit = { id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, code: input.code, name: input.name, status: 'ACTIVE', createdBy: input.actorId, createdAt: now, updatedAt: now } as const;
      await tx.insert(businessUnits).values(unit);
      await tx.insert(businessUnitMemberships).values({ id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, businessUnitId: unit.id, userId: input.actorId, role: 'UNIT_ADMIN', status: 'ACTIVE', createdBy: input.actorId, createdAt: now, updatedAt: now });
      return unit;
    });
  }
}

export class InMemoryBusinessUnitRepository implements BusinessUnitRepository {
  readonly values: BusinessUnit[] = [];
  async list(scope: BusinessUnitScope): Promise<BusinessUnit[]> { return this.values.filter((unit) => same(unit, scope) && unit.status === 'ACTIVE').sort((a, b) => a.name.localeCompare(b.name)); }
  async find(scope: BusinessUnitScope, id: string): Promise<BusinessUnit | undefined> { return this.values.find((unit) => same(unit, scope) && unit.id === id); }
  async create(input: CreateBusinessUnitInput): Promise<BusinessUnit> {
    const existing = this.values.find((unit) => same(unit, input) && unit.code === input.code);
    if (existing) return existing;
    const now = new Date();
    const unit: BusinessUnit = { id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, code: input.code, name: input.name, status: 'ACTIVE', createdBy: input.actorId, createdAt: now, updatedAt: now };
    this.values.push(unit);
    return unit;
  }
}

function same(unit: BusinessUnit, scope: BusinessUnitScope): boolean { return unit.tenantId === scope.tenantId && unit.companyId === scope.companyId; }
function fromRow(row: typeof businessUnits.$inferSelect): BusinessUnit { return { ...row, status: row.status as BusinessUnit['status'] }; }
