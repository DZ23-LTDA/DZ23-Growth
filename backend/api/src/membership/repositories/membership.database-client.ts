import { randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';

import {
  companies,
  companyMemberships,
  tenantMemberships,
  tenants,
} from './membership.schema.js';
import {
  readMemberPresetKey,
  readTenantMemberPresetKeys,
  reassignMemberPresetAfterRoleChange,
  reassignTenantMemberPresetsAfterRoleChange,
} from '../../access-control/access.repository.js';
import { businessUnitMemberships } from '../../business-units/index.js';
import { eraseLayoutOfPerson } from '../../workspace-records/workspace-records.repository.js';
import { LastAdminRequiredError, tenantChangeMayDropAdmin } from '../policies/member-management-policy.js';

import type { DatabaseService } from '../../database/index.js';
import type {
  CompanyMembershipRow,
  CompanyRow,
  TenantMembershipRow,
  TenantRow,
} from './membership.schema.js';
import type {
  CompanyMembershipPersistenceRow,
  MembershipCompanyPersistenceRow,
  MembershipPersistenceClient,
  MembershipTenantPersistenceRow,
  MembershipResolutionPersistenceSnapshot,
  TenantMembershipPersistenceRow,
} from './membership.persistence.js';

/** FIX-J2 (LGPD): desativada ou removida, a pessoa saiu, e os atalhos dela naquela empresa são apagados. Suspensa é pausa: ficam guardados. */
const leavesCompany = (status: string | undefined): boolean => status === 'disabled' || status === 'revoked';

type WhereExecutor<TRow> = {
  execute(): Promise<TRow[]>;
};

type SelectFromBuilder<TRow> = {
  where(condition: unknown): WhereExecutor<TRow>;
};

type SelectBuilder = {
  from(table: typeof tenants): SelectFromBuilder<TenantRow>;
  from(table: typeof companies): SelectFromBuilder<CompanyRow>;
  from(table: typeof tenantMemberships): SelectFromBuilder<TenantMembershipRow>;
  from(table: typeof companyMemberships): SelectFromBuilder<CompanyMembershipRow>;
};

type DrizzleMembershipClient = {
  select(): SelectBuilder;
  insert(table: typeof tenantMemberships): {
    values(value: Partial<TenantMembershipRow>): {
      returning(): Promise<TenantMembershipRow[]>;
    };
  };
  insert(table: typeof companyMemberships): {
    values(value: Partial<CompanyMembershipRow>): {
      returning(): Promise<CompanyMembershipRow[]>;
    };
  };
  update(table: typeof tenantMemberships): {
    set(values: Partial<TenantMembershipRow>): {
      where(condition: unknown): {
        returning(): Promise<TenantMembershipRow[]>;
      };
    };
  };
  update(table: typeof companyMemberships): {
    set(values: Partial<CompanyMembershipRow>): {
      where(condition: unknown): {
        returning(): Promise<CompanyMembershipRow[]>;
      };
    };
  };
};

export class DrizzleMembershipPersistenceClient implements MembershipPersistenceClient {
  constructor(private readonly database: DatabaseService) {}

  async resolveMembershipSnapshot(
    tenantId: string,
    companyId: string | undefined,
    userId: string,
  ): Promise<MembershipResolutionPersistenceSnapshot> {
    return this.database.withTenantReadScope(tenantId, async (transaction) => {
      const client = transaction as unknown as DrizzleMembershipClient;
      const tenantMembershipRows = await client
        .select()
        .from(tenantMemberships)
        .where(and(eq(tenantMemberships.tenantId, tenantId), eq(tenantMemberships.userId, userId)))
        .execute();
      const companyMembershipRows = await client
        .select()
        .from(companyMemberships)
        .where(and(eq(companyMemberships.tenantId, tenantId), eq(companyMemberships.userId, userId)))
        .execute();

      let selectedCompanyMembership: CompanyMembershipRow | undefined;
      let businessUnitIds: string[] = [];
      if (companyId) {
        await transaction.execute(sql`
          SELECT
            set_config('dz23.company_id', ${companyId}, true),
            set_config('dz23.business_unit_ids', '', true)
        `);
        const selectedRows = await client
          .select()
          .from(companyMemberships)
          .where(and(
            eq(companyMemberships.tenantId, tenantId),
            eq(companyMemberships.companyId, companyId),
            eq(companyMemberships.userId, userId),
          ))
          .execute();
        selectedCompanyMembership = selectedRows[0];
        const businessUnitRows = await transaction
          .select({ businessUnitId: businessUnitMemberships.businessUnitId })
          .from(businessUnitMemberships)
          .where(and(
            eq(businessUnitMemberships.tenantId, tenantId),
            eq(businessUnitMemberships.companyId, companyId),
            eq(businessUnitMemberships.userId, userId),
            eq(businessUnitMemberships.status, 'ACTIVE'),
          ));
        businessUnitIds = businessUnitRows.map((row) => row.businessUnitId);
      }

      return {
        ...(tenantMembershipRows[0] ? { tenantMembership: tenantMembershipRows[0] } : {}),
        companyMemberships: companyMembershipRows,
        ...(selectedCompanyMembership ? { selectedCompanyMembership } : {}),
        roles: [
          ...tenantMembershipRows.map((row) => row.role),
          ...companyMembershipRows.map((row) => row.role),
        ],
        businessUnitIds,
      };
    });
  }

  async findTenant(tenantId: string): Promise<MembershipTenantPersistenceRow | undefined> {
    const rows = await this.database.withTenantReadScope(tenantId, async (client) => (
      (client as unknown as DrizzleMembershipClient)
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .execute()
    ));

    return rows[0] ? tenantFromRow(rows[0]) : undefined;
  }

  async findCompany(tenantId: string, companyId: string): Promise<MembershipCompanyPersistenceRow | undefined> {
    const rows = await this.database.withTenantScope({ tenantId, companyId }, async (client) => (
      (client as unknown as DrizzleMembershipClient)
        .select()
        .from(companies)
        .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)))
        .execute()
    ));

    return rows[0] ? companyFromRow(rows[0]) : undefined;
  }

  async findTenantMembership(tenantId: string, userId: string): Promise<TenantMembershipPersistenceRow | undefined> {
    const rows = await this.database.withTenantReadScope(tenantId, async (client) => (
      (client as unknown as DrizzleMembershipClient)
        .select()
        .from(tenantMemberships)
        .where(and(eq(tenantMemberships.tenantId, tenantId), eq(tenantMemberships.userId, userId)))
        .execute()
    ));

    return rows[0] ? tenantMembershipFromRow(rows[0]) : undefined;
  }

  async findCompanyMembership(
    tenantId: string,
    companyId: string,
    userId: string,
  ): Promise<CompanyMembershipPersistenceRow | undefined> {
    const rows = await this.database.withTenantScope({ tenantId, companyId }, async (client) => (
      (client as unknown as DrizzleMembershipClient)
        .select()
        .from(companyMemberships)
        .where(and(
          eq(companyMemberships.tenantId, tenantId),
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.userId, userId),
        ))
        .execute()
    ));

    return rows[0] ? companyMembershipFromRow(rows[0]) : undefined;
  }

  async findCompanyMemberships(tenantId: string, userId: string): Promise<CompanyMembershipPersistenceRow[]> {
    const rows = await this.database.withTenantReadScope(tenantId, async (client) => (
      (client as unknown as DrizzleMembershipClient)
        .select()
        .from(companyMemberships)
        .where(and(eq(companyMemberships.tenantId, tenantId), eq(companyMemberships.userId, userId)))
        .execute()
    ));

    return rows.map(companyMembershipFromRow);
  }

  async findCompanyMembers(tenantId: string, companyId: string): Promise<CompanyMembershipPersistenceRow[]> {
    const rows = await this.database.withTenantScope({ tenantId, companyId }, async (client) => (
      (client as unknown as DrizzleMembershipClient)
        .select()
        .from(companyMemberships)
        .where(and(eq(companyMemberships.tenantId, tenantId), eq(companyMemberships.companyId, companyId)))
        .execute()
    ));

    return rows.map(companyMembershipFromRow);
  }

  async findTenantRoles(tenantId: string, userId: string): Promise<string[]> {
    const [tenantRows, companyRows] = await this.database.withTenantReadScope(tenantId, async (client) => {
      const scopedClient = client as unknown as DrizzleMembershipClient;
      const tenantRows = await scopedClient
        .select()
        .from(tenantMemberships)
        .where(and(eq(tenantMemberships.tenantId, tenantId), eq(tenantMemberships.userId, userId)))
        .execute();
      const companyRows = await scopedClient
        .select()
        .from(companyMemberships)
        .where(and(eq(companyMemberships.tenantId, tenantId), eq(companyMemberships.userId, userId)))
        .execute();

      return [tenantRows, companyRows] as const;
    });

    return [...tenantRows.map((row) => row.role), ...companyRows.map((row) => row.role)];
  }

  async findBusinessUnitMembershipIds(tenantId: string, companyId: string, userId: string): Promise<string[]> {
    return this.database.withTenantScope({ tenantId, companyId }, async (tx) => {
      const rows = await tx.select({ businessUnitId: businessUnitMemberships.businessUnitId })
        .from(businessUnitMemberships)
        .where(and(
          eq(businessUnitMemberships.tenantId, tenantId),
          eq(businessUnitMemberships.companyId, companyId),
          eq(businessUnitMemberships.userId, userId),
          eq(businessUnitMemberships.status, 'ACTIVE'),
        ));
      return rows.map((row) => row.businessUnitId);
    });
  }

  async updateCompanyMembership(
    tenantId: string,
    companyId: string,
    userId: string,
    patch: { role?: string; status?: string },
    onlyFromStatus?: string,
  ): Promise<CompanyMembershipPersistenceRow | undefined> {
    const rows = await this.database.withTenantScope({ tenantId, companyId }, async (client) => {
      // F1-FIX5 item 2.1: com troca de papel, o perfil pronto acompanha (mesma transação).
      const previousPresetKey = patch.role ? await readMemberPresetKey(client, { tenantId, companyId, userId }) : null;
      const updated = await (client as unknown as DrizzleMembershipClient)
        .update(companyMemberships)
        .set({
          ...patch,
          updatedAt: new Date(),
        })
        .where(and(
          eq(companyMemberships.tenantId, tenantId),
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.userId, userId),
          ...(onlyFromStatus ? [eq(companyMemberships.status, onlyFromStatus)] : []),
        ))
        .returning();
      if (patch.role && updated[0]) await reassignMemberPresetAfterRoleChange(client, { tenantId, companyId, userId, previousPresetKey });
      if (updated[0] && leavesCompany(patch.status)) await eraseLayoutOfPerson(client, { tenantId, companyId, userId });
      return updated;
    });

    return rows[0] ? companyMembershipFromRow(rows[0]) : undefined;
  }

  /**
   * F0-G2 itens 4 e 5: trava por inquilino (pg_advisory_xact_lock, liberada no fim da
   * transação), conta os OUTROS donos/admins ativos numa única consulta — vínculo de empresa
   * ativo, vínculo de inquilino ativo e papel efetivo de dono/admin (a mesma regra de
   * effectiveMembershipRole) — chama o guarda e altera, tudo na mesma transação. Duas remoções
   * simultâneas dos dois últimos admins se enfileiram: a segunda já conta a primeira e recusa.
   */
  async updateCompanyMembershipKeepingAdmin(
    tenantId: string,
    companyId: string,
    userId: string,
    patch: { role?: string; status?: string },
    guard: (otherActiveAdmins: number) => void,
  ): Promise<CompanyMembershipPersistenceRow | undefined> {
    const rows = await this.database.withTenantScope({ tenantId, companyId }, async (client) => {
      await client.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`dz23:membership-admins:${tenantId}`}, 0))`);
      const counted = await client.execute(sql`
        SELECT count(*)::int AS admins
          FROM company_memberships company_membership
          JOIN tenant_memberships tenant_membership
            ON tenant_membership.tenant_id = company_membership.tenant_id
           AND tenant_membership.user_id = company_membership.user_id
         WHERE company_membership.tenant_id = ${tenantId}
           AND company_membership.company_id = ${companyId}
           AND company_membership.user_id <> ${userId}
           AND company_membership.status = 'active'
           AND tenant_membership.status = 'active'
           AND (
             tenant_membership.role IN ('tenant_owner', 'tenant_admin')
             OR (
               tenant_membership.role NOT IN ('platform_owner', 'system')
               AND company_membership.role IN ('tenant_owner', 'tenant_admin', 'company_owner', 'company_admin')
             )
           )
      `);
      const first = counted.rows[0] as { admins?: number | string } | undefined;
      guard(Number(first?.admins ?? 0));
      const previousPresetKey = patch.role ? await readMemberPresetKey(client, { tenantId, companyId, userId }) : null;
      const updated = await (client as unknown as DrizzleMembershipClient)
        .update(companyMemberships)
        .set({ ...patch, updatedAt: new Date() })
        .where(and(
          eq(companyMemberships.tenantId, tenantId),
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.userId, userId),
        ))
        .returning();
      // F1-FIX5 item 2.1: rebaixar troca o perfil pronto do papel anterior pelo do novo.
      if (patch.role && updated[0]) await reassignMemberPresetAfterRoleChange(client, { tenantId, companyId, userId, previousPresetKey });
      if (updated[0] && leavesCompany(patch.status)) await eraseLayoutOfPerson(client, { tenantId, companyId, userId });
      return updated;
    });

    return rows[0] ? companyMembershipFromRow(rows[0]) : undefined;
  }

  async updateTenantMembership(
    tenantId: string,
    userId: string,
    patch: { role?: string; status?: string },
    onlyFromStatus?: string,
  ): Promise<TenantMembershipPersistenceRow | undefined> {
    const rows = await this.database.withTenantReadScope(tenantId, async (client) => {
      if (tenantChangeMayDropAdmin(patch)) {
        // F0-G3 item 3: mesma trava por inquilino da troca na empresa (updateCompanyMembershipKeepingAdmin)
        // e, na MESMA transação, a guarda de último admin: se o alvo é dono/admin efetivo de alguma
        // empresa (vínculos ativos, regra DEC-50) e deixa de ser, essa empresa precisa de outro
        // dono/admin ativo (mesma conta da guarda na empresa). Senão, 409 e nada muda.
        await client.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`dz23:membership-admins:${tenantId}`}, 0))`);
        const roleAfter = patch.role ?? null;
        const statusAfter = patch.status ?? null;
        const orphaned = await client.execute(sql`
          SELECT company_membership.company_id::text AS company_id
            FROM tenant_memberships target
            JOIN company_memberships company_membership
              ON company_membership.tenant_id = target.tenant_id
             AND company_membership.user_id = target.user_id
           WHERE target.tenant_id = ${tenantId}
             AND target.user_id = ${userId}
             AND target.status = 'active'
             AND (${onlyFromStatus ?? null}::text IS NULL OR target.status::text = ${onlyFromStatus ?? null}::text)
             AND company_membership.status = 'active'
             AND (
               target.role::text IN ('tenant_owner', 'tenant_admin')
               OR (
                 target.role::text NOT IN ('platform_owner', 'system')
                 AND company_membership.role::text IN ('tenant_owner', 'tenant_admin', 'company_owner', 'company_admin')
               )
             )
             AND NOT (
               COALESCE(${statusAfter}::text, target.status::text) = 'active'
               AND (
               COALESCE(${roleAfter}::text, target.role::text) IN ('tenant_owner', 'tenant_admin')
               OR (
                 COALESCE(${roleAfter}::text, target.role::text) NOT IN ('platform_owner', 'system')
                 AND company_membership.role::text IN ('tenant_owner', 'tenant_admin', 'company_owner', 'company_admin')
               )
             )
             )
             AND NOT EXISTS (
               SELECT 1
                 FROM company_memberships other_company
                 JOIN tenant_memberships other_tenant
                   ON other_tenant.tenant_id = other_company.tenant_id
                  AND other_tenant.user_id = other_company.user_id
                WHERE other_company.tenant_id = company_membership.tenant_id
                  AND other_company.company_id = company_membership.company_id
                  AND other_company.user_id <> target.user_id
                  AND other_company.status = 'active'
                  AND other_tenant.status = 'active'
                  AND (
               other_tenant.role::text IN ('tenant_owner', 'tenant_admin')
               OR (
                 other_tenant.role::text NOT IN ('platform_owner', 'system')
                 AND other_company.role::text IN ('tenant_owner', 'tenant_admin', 'company_owner', 'company_admin')
               )
             )
             )
           LIMIT 1
        `);
        if (orphaned.rows.length > 0) throw new LastAdminRequiredError();
      }
      // F1-FIX6 item 4: com troca de papel no inquilino, o perfil pronto acompanha em cada empresa
      // (mesma regra da FIX5, mesma transação).
      const snapshots = patch.role ? await readTenantMemberPresetKeys(client, { tenantId, userId }) : [];
      const updated = await (client as unknown as DrizzleMembershipClient)
        .update(tenantMemberships)
        .set({
          ...patch,
          updatedAt: new Date(),
        })
        .where(and(
          eq(tenantMemberships.tenantId, tenantId),
          eq(tenantMemberships.userId, userId),
          ...(onlyFromStatus ? [eq(tenantMemberships.status, onlyFromStatus)] : []),
        ))
        .returning();
      if (patch.role && updated[0]) await reassignTenantMemberPresetsAfterRoleChange(client, { tenantId, userId, snapshots });
      return updated;
    });

    return rows[0] ? tenantMembershipFromRow(rows[0]) : undefined;
  }

  async insertTenantMembership(
    tenantId: string,
    userId: string,
    input: { role: string; status: string },
  ): Promise<TenantMembershipPersistenceRow> {
    const now = new Date();
    const rows = await this.database.withTenantReadScope(tenantId, async (client) => (
      (client as unknown as DrizzleMembershipClient)
        .insert(tenantMemberships)
        .values({
          id: randomUUID(),
          tenantId,
          userId,
          role: input.role,
          status: input.status,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
    ));

    const row = rows[0];
    if (!row) {
      throw new Error('TENANT_MEMBERSHIP_CREATE_FAILED');
    }

    return tenantMembershipFromRow(row);
  }

  async insertCompanyMembership(
    tenantId: string,
    companyId: string,
    userId: string,
    input: { role: string; status: string },
  ): Promise<CompanyMembershipPersistenceRow> {
    const now = new Date();
    const rows = await this.database.withTenantScope({ tenantId, companyId }, async (client) => (
      (client as unknown as DrizzleMembershipClient)
        .insert(companyMemberships)
        .values({
          id: randomUUID(),
          tenantId,
          companyId,
          userId,
          role: input.role,
          status: input.status,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
    ));

    const row = rows[0];
    if (!row) {
      throw new Error('COMPANY_MEMBERSHIP_CREATE_FAILED');
    }

    return companyMembershipFromRow(row);
  }
}

function tenantFromRow(row: TenantRow): MembershipTenantPersistenceRow {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function companyFromRow(row: CompanyRow): MembershipCompanyPersistenceRow {
  return {
    id: row.id,
    tenantId: row.tenantId,
    slug: row.slug,
    name: row.name,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function tenantMembershipFromRow(row: TenantMembershipRow): TenantMembershipPersistenceRow {
  return {
    id: row.id,
    tenantId: row.tenantId,
    userId: row.userId,
    role: row.role,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function companyMembershipFromRow(row: CompanyMembershipRow): CompanyMembershipPersistenceRow {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    userId: row.userId,
    role: row.role,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
