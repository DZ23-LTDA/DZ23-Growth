import { randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';

import { tenantMemberships, companyMemberships, companies } from '../../membership/index.js';
import { assignMemberPresetProfile, provisionCompanyAccessPresets } from '../../access-control/access.repository.js';
import { provisionFinanceDefaults } from '../../finance/setup/setup.repository.js';

import type { DatabaseService } from '../../database/index.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type {
  CompanyMembershipRow,
  CompanyRow,
  TenantMembershipRow,
  TenantRow,
} from '../../membership/index.js';
import type {
  PlatformOwnerCompany,
  PlatformOwnerMembership,
  PlatformOwnerProvisioningRepository,
  PlatformOwnerTenant,
  PlatformOwnerUser,
} from './initial-platform-owner.types.js';

type WhereExecutor = {
  execute(): Promise<unknown[]>;
};

type SelectFromBuilder = {
  where(condition: unknown): WhereExecutor;
};

type SelectBuilder = {
  from(table: unknown): SelectFromBuilder;
};

type InsertBuilder = {
  values(value: Record<string, unknown>): {
    returning(): {
      execute(): Promise<unknown[]>;
    };
  };
};

type DrizzlePlatformOwnerClient = {
  select(): SelectBuilder;
  insert(table: unknown): InsertBuilder;
};

export class DrizzlePlatformOwnerRepository implements PlatformOwnerProvisioningRepository {
  constructor(private readonly database: DatabaseService) {}

  async findTenantBySlug(slug: string): Promise<PlatformOwnerTenant | undefined> {
    const result = await this.database.getClient().execute(sql`
      SELECT id, slug, name, status
      FROM find_provisioning_tenant_by_slug(${slug})
    `);
    const rows = result.rows;

    return rows[0] ? tenantFromRow(rows[0] as TenantRow) : undefined;
  }

  async createTenant(input: { slug: string; name: string }): Promise<PlatformOwnerTenant> {
    const result = await this.database.getClient().execute(sql`
      SELECT id, slug, name, status
      FROM create_provisioning_tenant(
        ${randomUUID()}::uuid,
        ${input.slug},
        ${input.name}
      )
    `);
    const rows = result.rows;

    return tenantFromRow(expectRow<TenantRow>(rows));
  }

  async findCompanyBySlug(input: { tenantId: string; slug: string }): Promise<PlatformOwnerCompany | undefined> {
    const rows = await this.database.withTenantReadScope(input.tenantId, async (client) => (
      (client as unknown as DrizzlePlatformOwnerClient)
        .select()
        .from(companies)
        .where(and(eq(companies.tenantId, input.tenantId), eq(companies.slug, input.slug)))
        .execute()
    ));

    return rows[0] ? companyFromRow(rows[0] as CompanyRow) : undefined;
  }

  async createCompany(input: { tenantId: string; slug: string; name: string }): Promise<PlatformOwnerCompany> {
    const now = new Date();
    const companyId = randomUUID();
    const rows = await this.database.withTenantScope({
      tenantId: input.tenantId,
      companyId,
    }, async (client) => {
      const inserted = await (client as unknown as DrizzlePlatformOwnerClient)
        .insert(companies)
        .values({
          id: companyId,
          tenantId: input.tenantId,
          slug: input.slug,
          name: input.name,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .execute();
      // F1-C3: a empresa nasce com os 8 perfis prontos, na mesma transação e no mesmo escopo.
      // F3-B1: padrões do financeiro (categorias, "Caixa da empresa", configurações) na mesma transação.
      await provisionFinanceDefaults(client, { tenantId: input.tenantId, companyId });
      await provisionCompanyAccessPresets(client, { tenantId: input.tenantId, companyId });
      return inserted;
    });

    return companyFromRow(expectRow<CompanyRow>(rows));
  }

  async findUserByEmail(email: string): Promise<PlatformOwnerUser | undefined> {
    const result = await this.database.getClient().execute(sql`
      SELECT id, email, name, status
      FROM lookup_user_by_email(${email})
    `);
    const row = result.rows[0] as PlatformOwnerUser | undefined;
    return row ? userFromRow(row) : undefined;
  }

  async createUser(input: { email: string; name: string }): Promise<PlatformOwnerUser> {
    const userId = randomUUID();
    const row = await this.database.transactions().run(async ({ client }) => {
      const transaction = client as DatabaseTransaction;
      const created = await transaction.execute(sql`
        SELECT id, name, status
        FROM create_pending_user(
          ${userId}::uuid,
          ${input.email},
          ${input.name}
        )
      `);
      expectRow(created.rows);
      const activated = await transaction.execute(sql`
        SELECT id, name, status
        FROM activate_pending_user(${userId}::uuid)
      `);
      return expectRow<{ id: string; name: string; status: string }>(activated.rows);
    });

    return userFromRow({ ...row, email: input.email });
  }

  async findTenantMembership(input: { tenantId: string; userId: string }): Promise<PlatformOwnerMembership | undefined> {
    const rows = await this.database.withTenantReadScope(input.tenantId, async (client) => (
      (client as unknown as DrizzlePlatformOwnerClient)
        .select()
        .from(tenantMemberships)
        .where(and(
          eq(tenantMemberships.tenantId, input.tenantId),
          eq(tenantMemberships.userId, input.userId),
        ))
        .execute()
    ));

    return rows[0] ? tenantMembershipFromRow(rows[0] as TenantMembershipRow) : undefined;
  }

  async createTenantMembership(input: { tenantId: string; userId: string }): Promise<PlatformOwnerMembership> {
    const now = new Date();
    const rows = await this.database.withTenantReadScope(input.tenantId, async (client) => (
      (client as unknown as DrizzlePlatformOwnerClient)
        .insert(tenantMemberships)
        .values({
          id: randomUUID(),
          tenantId: input.tenantId,
          userId: input.userId,
          role: 'platform_owner',
          status: 'active',
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .execute()
    ));

    return tenantMembershipFromRow(expectRow<TenantMembershipRow>(rows));
  }

  async findCompanyMembership(input: {
    tenantId: string;
    companyId: string;
    userId: string;
  }): Promise<PlatformOwnerMembership | undefined> {
    const rows = await this.database.withTenantScope(input, async (client) => (
      (client as unknown as DrizzlePlatformOwnerClient)
        .select()
        .from(companyMemberships)
        .where(and(
          eq(companyMemberships.tenantId, input.tenantId),
          eq(companyMemberships.companyId, input.companyId),
          eq(companyMemberships.userId, input.userId),
        ))
        .execute()
    ));

    return rows[0] ? companyMembershipFromRow(rows[0] as CompanyMembershipRow) : undefined;
  }

  async createCompanyMembership(input: {
    tenantId: string;
    companyId: string;
    userId: string;
  }): Promise<PlatformOwnerMembership> {
    const now = new Date();
    const rows = await this.database.withTenantScope(input, async (client) => {
      const inserted = await (client as unknown as DrizzlePlatformOwnerClient)
        .insert(companyMemberships)
        .values({
          id: randomUUID(),
          tenantId: input.tenantId,
          companyId: input.companyId,
          userId: input.userId,
          role: 'platform_owner',
          status: 'active',
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .execute();
      // F1-C3: o vínculo novo aponta para o perfil pronto do papel.
      await assignMemberPresetProfile(client, { ...input, tenantRole: null, companyRole: 'platform_owner' });
      return inserted;
    });

    return companyMembershipFromRow(expectRow<CompanyMembershipRow>(rows));
  }

  private client(): DrizzlePlatformOwnerClient {
    return this.database.getClient() as unknown as DrizzlePlatformOwnerClient;
  }
}

function tenantFromRow(row: TenantRow): PlatformOwnerTenant {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status === 'active' ? 'active' : 'inactive',
  };
}

function companyFromRow(row: CompanyRow): PlatformOwnerCompany {
  return {
    id: row.id,
    tenantId: row.tenantId,
    slug: row.slug,
    name: row.name,
    status: row.status === 'active' ? 'active' : 'inactive',
  };
}

function userFromRow(row: { id: string; email: string; name: string; status: string }): PlatformOwnerUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    status: platformOwnerUserStatus(row.status),
  };
}

function platformOwnerUserStatus(status: string): PlatformOwnerUser['status'] {
  return ['active', 'inactive', 'suspended', 'blocked', 'pending'].includes(status)
    ? status as PlatformOwnerUser['status']
    : 'inactive';
}

function tenantMembershipFromRow(row: TenantMembershipRow): PlatformOwnerMembership {
  return {
    id: row.id,
    tenantId: row.tenantId,
    userId: row.userId,
    role: 'platform_owner',
    status: 'active',
  };
}

function companyMembershipFromRow(row: CompanyMembershipRow): PlatformOwnerMembership {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    userId: row.userId,
    role: 'platform_owner',
    status: 'active',
  };
}

function expectRow<TRow>(rows: unknown[]): TRow {
  const row = rows[0];
  if (!row) {
    throw new Error('PLATFORM_OWNER_CREATE_FAILED');
  }

  return row as TRow;
}
