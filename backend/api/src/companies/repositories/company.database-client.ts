import { and, eq } from 'drizzle-orm';

import { companies } from '../../membership/repositories/index.js';

import type { DatabaseService } from '../../database/index.js';
import type { CompanyRow } from '../../membership/repositories/index.js';
import type {
  CompanyPersistenceClient,
  CompanyPersistenceRow,
} from './company.persistence.js';

type WhereExecutor<TRow> = {
  execute(): Promise<TRow[]>;
};

type SelectFromBuilder<TRow> = {
  where(condition: unknown): WhereExecutor<TRow>;
};

type SelectBuilder = {
  from(table: typeof companies): SelectFromBuilder<CompanyRow>;
};

type DrizzleCompanyClient = {
  select(): SelectBuilder;
  update(table: typeof companies): {
    set(values: Partial<CompanyRow>): {
      where(condition: unknown): {
        returning(): Promise<CompanyRow[]>;
      };
    };
  };
};

export class DrizzleCompanyPersistenceClient implements CompanyPersistenceClient {
  constructor(private readonly database: DatabaseService) {}

  async findCompanyById(tenantId: string, companyId: string): Promise<CompanyPersistenceRow | undefined> {
    const rows = await this.database.withTenantScope({ tenantId, companyId }, async (client) => (
      (client as unknown as DrizzleCompanyClient)
        .select()
        .from(companies)
        .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)))
        .execute()
    ));

    return rows[0] ? companyFromRow(rows[0]) : undefined;
  }

  async findCompanyBySlug(tenantId: string, slug: string): Promise<CompanyPersistenceRow | undefined> {
    const rows = await this.database.withTenantReadScope(tenantId, async (client) => (
      (client as unknown as DrizzleCompanyClient)
        .select()
        .from(companies)
        .where(and(eq(companies.tenantId, tenantId), eq(companies.slug, slug)))
        .execute()
    ));

    return rows[0] ? companyFromRow(rows[0]) : undefined;
  }

  async findCompaniesByTenant(tenantId: string): Promise<CompanyPersistenceRow[]> {
    const rows = await this.database.withTenantReadScope(tenantId, async (client) => (
      (client as unknown as DrizzleCompanyClient)
        .select()
        .from(companies)
        .where(eq(companies.tenantId, tenantId))
        .execute()
    ));

    return rows.map(companyFromRow);
  }

  async updateCompanyProfile(input: {
    tenantId: string;
    companyId: string;
    name?: string;
    slug?: string;
    type?: string;
  }): Promise<CompanyPersistenceRow | undefined> {
    const rows = await this.database.withTenantScope({
      tenantId: input.tenantId,
      companyId: input.companyId,
    }, async (client) => (
      (client as unknown as DrizzleCompanyClient)
        .update(companies)
        .set({
          ...(input.name ? { name: input.name } : {}),
          ...(input.slug ? { slug: input.slug } : {}),
          ...(input.type ? { type: input.type } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(companies.tenantId, input.tenantId), eq(companies.id, input.companyId)))
        .returning()
    ));

    return rows[0] ? companyFromRow(rows[0]) : undefined;
  }

}

function companyFromRow(row: CompanyRow): CompanyPersistenceRow {
  return {
    id: row.id,
    tenantId: row.tenantId,
    slug: row.slug,
    name: row.name,
    status: row.status,
    ...(row.type ? { type: row.type } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
