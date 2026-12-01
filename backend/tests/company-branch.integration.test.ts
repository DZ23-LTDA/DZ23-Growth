import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { CompaniesService, CompanyRepositoryFactory } from '../api/src/companies/index.js';
import { CompanySettingsRepository, CompanySettingsService } from '../api/src/companies/settings/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F1-A4 no Postgres real (migração 20261201100000_company_branch.sql):
 *   - o serviço grava ramo, subtipo, origem e confirmação em company_settings e sincroniza
 *     companies.type pelo repositório Drizzle, como dz23_app, sob RLS;
 *   - as CHECKs recusam ramo fora da lista, subtipo de outro ramo, origem inválida,
 *     onboarding_state que não é objeto e companies.type fora da lista;
 *   - a política company_settings_app_scope continua por empresa: o escopo da empresa B não lê
 *     nem escreve o ramo da empresa A, nem o tipo dela em companies.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const actorId = randomUUID();

type PgError = { code?: string; constraint?: string };

const systemContext = () => createTenantContext({
  identity: { tenantId },
  scope: 'tenant',
  source: 'system_operation',
  systemOperation: true,
  policy: { allowSystemOperation: true },
});

describeWithDatabase('F1-A4: ramo da empresa no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let service: CompanySettingsService;
  let companies: CompaniesService;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await cleanup();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino A4', 'active')", [tenantId, `tenant-a4-${tenantId}`]);
    for (const company of [companyA, companyB]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa A4', 'active')", [company, tenantId, `company-a4-${company}`]);
    }
    const config = ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    }));
    database = new DatabaseService(config);
    companies = new CompaniesService(new CompanyRepositoryFactory(config, database));
    service = new CompanySettingsService(new CompanySettingsRepository(database), companies);
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown?.().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  async function rawSettings(companyId: string) {
    const { rows } = await admin.query<{
      business_branch: string | null; business_subtype: string | null; branch_source: string | null;
      branch_confirmed_at: Date | null; cnae_secondary: string[]; onboarding_state: Record<string, unknown>;
    }>('SELECT business_branch, business_subtype, branch_source, branch_confirmed_at, cnae_secondary, onboarding_state FROM company_settings WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL', [tenantId, companyId]);
    return rows[0];
  }

  async function rawType(companyId: string): Promise<string | null | undefined> {
    const { rows } = await admin.query<{ type: string | null }>('SELECT type FROM companies WHERE id::text = $1', [companyId]);
    return rows[0]?.type;
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function inAppScope<T>(companyId: string, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  it('grava comercio/varejo, confirma, sincroniza companies.type e troca livre para misto', async () => {
    expect(await rawType(companyA)).toBeNull();

    const saved = await service.update(systemContext(), {
      tenantId, companyId: companyA, actorId, patch: { businessBranch: 'comercio', businessSubtype: 'varejo' },
    });
    expect(saved).toMatchObject({
      businessBranch: 'comercio', businessSubtype: 'varejo', branchSource: 'manual', cnaeSecondary: [], onboardingState: {},
    });
    expect(typeof saved.branchConfirmedAt).toBe('string');
    expect(await rawSettings(companyA)).toMatchObject({
      business_branch: 'comercio', business_subtype: 'varejo', branch_source: 'manual', cnae_secondary: [], onboarding_state: {},
    });
    expect((await rawSettings(companyA))?.branch_confirmed_at).toBeInstanceOf(Date);
    expect(await rawType(companyA)).toBe('commerce');
    expect((await companies.getCompanyById(systemContext(), companyA))?.type).toBe('commerce');

    await service.update(systemContext(), { tenantId, companyId: companyA, actorId, patch: { businessBranch: 'misto' } });
    expect(await rawSettings(companyA)).toMatchObject({ business_branch: 'misto', business_subtype: null });
    expect(await rawType(companyA)).toBe('services_and_commerce');

    await service.update(systemContext(), {
      tenantId, companyId: companyA, actorId, patch: { businessBranch: 'servicos', businessSubtype: 'obras_instalacoes', branchSource: 'cnae' },
    });
    expect(await rawSettings(companyA)).toMatchObject({ business_branch: 'servicos', business_subtype: 'obras_instalacoes', branch_source: 'cnae' });
    expect(await rawType(companyA)).toBe('services');
    // A empresa B não foi tocada.
    expect(await rawType(companyB)).toBeNull();
    expect(await rawSettings(companyB)).toBeUndefined();
  });

  it('subtipo de outro ramo é BRANCH_SUBTYPE_MISMATCH e nada muda no banco', async () => {
    const before = await rawSettings(companyA);
    await expect(service.update(systemContext(), {
      tenantId, companyId: companyA, actorId, patch: { businessBranch: 'industria', businessSubtype: 'varejo' },
    })).rejects.toMatchObject({ code: 'BRANCH_SUBTYPE_MISMATCH', statusCode: 400 });
    expect(await rawSettings(companyA)).toEqual(before);
    expect(await rawType(companyA)).toBe('services');
  });

  it('as CHECKs recusam valores fora da lista mesmo por escrita direta', async () => {
    const update = (set: string) => admin.query(`UPDATE company_settings SET ${set} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyA]);
    expect(await errorOf(update("business_branch = 'agro'"))).toMatchObject({ code: '23514', constraint: 'company_settings_business_branch_check' });
    expect(await errorOf(update("business_branch = 'servicos', business_subtype = 'varejo'"))).toMatchObject({ code: '23514', constraint: 'company_settings_business_subtype_check' });
    expect(await errorOf(update("business_branch = 'misto', business_subtype = 'varejo'"))).toMatchObject({ code: '23514', constraint: 'company_settings_business_subtype_check' });
    expect(await errorOf(update("branch_source = 'chute'"))).toMatchObject({ code: '23514', constraint: 'company_settings_branch_source_check' });
    expect(await errorOf(update("onboarding_state = '[]'::jsonb"))).toMatchObject({ code: '23514', constraint: 'company_settings_onboarding_state_object_check' });
    expect(await errorOf(update('onboarding_state = NULL'))).toMatchObject({ code: '23502' });
    expect(await errorOf(update('cnae_secondary = NULL'))).toMatchObject({ code: '23502' });
    expect(await errorOf(admin.query("UPDATE companies SET type = 'agro' WHERE id::text = $1", [companyA])))
      .toMatchObject({ code: '23514', constraint: 'companies_type_check' });
  });

  it('o escopo da empresa B não lê nem escreve o ramo nem o tipo da empresa A (RLS por empresa)', async () => {
    await inAppScope(companyB, async () => {
      const read = await app.query('SELECT business_branch FROM company_settings WHERE company_id = $1', [companyA]);
      expect(read.rowCount).toBe(0);
      const write = await app.query("UPDATE company_settings SET business_branch = 'comercio' WHERE company_id = $1", [companyA]);
      expect(write.rowCount).toBe(0);
      const type = await app.query("UPDATE companies SET type = 'commerce' WHERE id::text = $1", [companyA]);
      expect(type.rowCount).toBe(0);
    });
    await inAppScope(companyA, async () => {
      const read = await app.query<{ business_branch: string }>('SELECT business_branch FROM company_settings WHERE company_id = $1', [companyA]);
      expect(read.rows).toEqual([{ business_branch: 'servicos' }]);
    });
    expect(await rawSettings(companyA)).toMatchObject({ business_branch: 'servicos' });
    expect(await rawType(companyA)).toBe('services');
  });

  it('RLS forçado e políticas por empresa no lugar depois da migração', async () => {
    const { rows } = await admin.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid IN ('public.company_settings'::regclass, 'public.companies'::regclass) ORDER BY relname",
    );
    expect(rows).toEqual([
      { relname: 'companies', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'company_settings', relrowsecurity: true, relforcerowsecurity: true },
    ]);
    const policies = await admin.query<{ policyname: string }>(
      "SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'company_settings' ORDER BY policyname",
    );
    expect(policies.rows.map((row) => row.policyname)).toEqual(['company_settings_app_scope', 'company_settings_migrator']);
    const applied = await admin.query("SELECT status FROM schema_migrations WHERE filename = '20261201100000_company_branch.sql'");
    expect(applied.rows).toEqual([{ status: 'applied' }]);
  });
});
