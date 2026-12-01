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
 * F1-FIX1 no Postgres real (migração 20261201150000_f1fix1_guardas.sql), banco descartável dz23_f1_fix1:
 *   - item 2: como dz23_app, perfil pronto não muda is_system, preset_key nem name, não é apagado
 *     e as concessões dele não entram, mudam nem saem; perfil próprio segue editável; empresa nova
 *     ganha os presets pela função de provisionamento (F1-C3, migração 20261201160000);
 *   - item 2: subtipo com ramo NULL é recusado pela CHECK;
 *   - item 3: ramo e tipo na mesma transação: se a escrita do tipo falhar, o ramo não fica gravado.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyNew = randomUUID();
const actorId = randomUUID();

type PgError = { code?: string; message?: string; constraint?: string };

describeWithDatabase('F1-FIX1: guardas no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let systemProfile = '';
  let customProfile = '';

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await cleanup();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino FIX1', 'active')", [tenantId, `tenant-fix1-${tenantId}`]);
    for (const company of [companyA, companyNew]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status, type) VALUES ($1, $2, $3, 'Empresa FIX1', 'active', 'services')", [company, tenantId, `company-fix1-${company}`]);
    }
    systemProfile = (await admin.query<{ id: string }>(
      "INSERT INTO access_profiles (tenant_id, company_id, name, preset_key, is_system) VALUES ($1, $2, 'Dono', 'dono', true) RETURNING id::text",
      [tenantId, companyA],
    )).rows[0]!.id;
    customProfile = (await admin.query<{ id: string }>(
      "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Perfil Próprio') RETURNING id::text",
      [tenantId, companyA],
    )).rows[0]!.id;
    for (const profile of [systemProfile, customProfile]) {
      await admin.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'customers', ARRAY['view'])",
        [profile, tenantId, companyA],
      );
    }
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** Cada chamada numa transação própria, como dz23_app no escopo da empresa, desfeita no fim. */
  async function asApp<T>(companyId: string, work: () => Promise<T>, commit = false): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  const immutable = { code: '42501', message: 'ACCESS_PROFILE_SYSTEM_IMMUTABLE' };
  const grantsImmutable = { code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' };

  it('o app roda como dz23_app (sanidade do teste)', async () => {
    const { rows } = await app.query<{ current_user: string }>('SELECT current_user');
    expect(rows).toEqual([{ current_user: 'dz23_app' }]);
  });

  it('perfil pronto: is_system, preset_key e name não mudam', async () => {
    for (const set of ['is_system = false', "preset_key = 'vendedor'", "name = 'Chefe'", 'is_system = false, preset_key = NULL']) {
      const error = await errorOf(asApp(companyA, () => app.query(`UPDATE access_profiles SET ${set} WHERE id = $1`, [systemProfile])));
      expect(error, set).toMatchObject(immutable);
    }
    // Carimbo de atualização (sem mudar identidade) continua permitido.
    const touched = await asApp(companyA, () => app.query('UPDATE access_profiles SET updated_at = now() WHERE id = $1', [systemProfile]));
    expect(touched.rowCount).toBe(1);
    const { rows } = await admin.query('SELECT name, preset_key, is_system FROM access_profiles WHERE id = $1', [systemProfile]);
    expect(rows).toEqual([{ name: 'Dono', preset_key: 'dono', is_system: true }]);
  });

  it('perfil pronto não é apagado pelo app', async () => {
    const deleted = await asApp(companyA, () => app.query('DELETE FROM access_profiles WHERE id = $1', [systemProfile]));
    expect(deleted.rowCount).toBe(0);
    expect((await admin.query('SELECT 1 FROM access_profiles WHERE id = $1', [systemProfile])).rowCount).toBe(1);
  });

  it('concessões do perfil pronto não entram, não mudam e não saem', async () => {
    const insert = await errorOf(asApp(companyA, () => app.query(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'audit', ARRAY['view'])",
      [systemProfile, tenantId, companyA],
    )));
    expect(insert).toMatchObject(grantsImmutable);
    const update = await errorOf(asApp(companyA, () => app.query(
      "UPDATE access_profile_grants SET actions = ARRAY['view','delete'] WHERE profile_id = $1", [systemProfile],
    )));
    expect(update).toMatchObject(grantsImmutable);
    const remove = await errorOf(asApp(companyA, () => app.query('DELETE FROM access_profile_grants WHERE profile_id = $1', [systemProfile])));
    expect(remove).toMatchObject(grantsImmutable);
    // Mover uma concessão do perfil próprio para o pronto também é mexer no pronto.
    const move = await errorOf(asApp(companyA, () => app.query(
      'UPDATE access_profile_grants SET profile_id = $1 WHERE profile_id = $2', [systemProfile, customProfile],
    )));
    expect(move).toMatchObject(grantsImmutable);
    const { rows } = await admin.query('SELECT resource, actions FROM access_profile_grants WHERE profile_id = $1', [systemProfile]);
    expect(rows).toEqual([{ resource: 'customers', actions: ['view'] }]);
  });

  it('perfil próprio segue editável, mas não vira perfil pronto', async () => {
    await asApp(companyA, async () => {
      expect((await app.query("UPDATE access_profiles SET name = 'Vendas Loja' WHERE id = $1", [customProfile])).rowCount).toBe(1);
      expect((await app.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'sales', ARRAY['view','create'])",
        [customProfile, tenantId, companyA],
      )).rowCount).toBe(1);
      expect((await app.query("UPDATE access_profile_grants SET actions = ARRAY['view','edit'] WHERE profile_id = $1 AND resource = 'customers'", [customProfile])).rowCount).toBe(1);
      expect((await app.query("DELETE FROM access_profile_grants WHERE profile_id = $1 AND resource = 'sales'", [customProfile])).rowCount).toBe(1);
      expect((await app.query('DELETE FROM access_profiles WHERE id = $1', [customProfile])).rowCount).toBe(1);
    });
    const promote = await errorOf(asApp(companyA, () => app.query(
      "UPDATE access_profiles SET is_system = true, preset_key = 'vendedor' WHERE id = $1", [customProfile],
    )));
    expect(promote).toMatchObject(immutable);
  });

  // F1-C3 (20261201160000): o caminho por xmin saiu; a empresa nova ganha os presets pela função
  // dz23_private.provision_company_access_presets, e o app não cria perfil pronto nem concessão nele.
  it('empresa nova ganha os perfis prontos pela função de provisionamento; o app sozinho não', async () => {
    const direct = await errorOf(asApp(companyNew, () => app.query(
      "INSERT INTO access_profiles (tenant_id, company_id, name, preset_key, is_system) VALUES ($1, $2, 'Dono', 'dono', true)",
      [tenantId, companyNew],
    )));
    expect(direct).toMatchObject(immutable);
    await asApp(companyNew, () => app.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, companyNew]), true);
    const { rows } = await admin.query<{ id: string }>("SELECT id::text FROM access_profiles WHERE company_id = $1 AND is_system AND preset_key = 'dono'", [companyNew]);
    expect(rows).toHaveLength(1);
    const later = await errorOf(asApp(companyNew, () => app.query(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'audit', ARRAY['view'])",
      [rows[0]!.id, tenantId, companyNew],
    )));
    expect(later).toMatchObject(grantsImmutable);
  });

  it('subtipo com ramo NULL é recusado pela CHECK', async () => {
    await admin.query(
      "INSERT INTO company_settings (id, tenant_id, company_id, business_branch, business_subtype) VALUES ($1, $2, $3, 'comercio', 'varejo')",
      [randomUUID(), tenantId, companyA],
    );
    const orphan = await errorOf(admin.query(
      "UPDATE company_settings SET business_branch = NULL WHERE tenant_id = $1 AND company_id = $2", [tenantId, companyA],
    ));
    expect(orphan).toMatchObject({ code: '23514', constraint: 'company_settings_business_subtype_check' });
    const cleared = await admin.query(
      'UPDATE company_settings SET business_branch = NULL, business_subtype = NULL WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA],
    );
    expect(cleared.rowCount).toBe(1);
    await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]);
  });

  it('item 3: se a escrita do tipo falhar, o ramo não fica gravado (mesma transação)', async () => {
    const config = ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '1500',
    }));
    const database = new DatabaseService(config);
    const companies = new CompaniesService(new CompanyRepositoryFactory(config, database));
    const service = new CompanySettingsService(new CompanySettingsRepository(database), companies);
    const context = createTenantContext({
      identity: { tenantId },
      scope: 'tenant',
      source: 'system_operation',
      systemOperation: true,
      policy: { allowSystemOperation: true },
    });
    await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]);
    const locker = new Client({ connectionString: migrationUrl });
    await locker.connect();
    try {
      // Trava a linha da empresa: a escrita do tipo estoura o statement_timeout e falha.
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM companies WHERE id = $1 FOR UPDATE', [companyA]);
      await expect(service.update(context, {
        tenantId, companyId: companyA, actorId, patch: { businessBranch: 'comercio', businessSubtype: 'varejo' },
      })).rejects.toBeDefined();
      await locker.query('ROLLBACK');

      const settings = await admin.query('SELECT business_branch FROM company_settings WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA]);
      expect(settings.rows).toEqual([]);
      expect((await admin.query('SELECT type FROM companies WHERE id = $1', [companyA])).rows).toEqual([{ type: 'services' }]);

      // Sem a trava, as duas escritas ficam juntas.
      await service.update(context, {
        tenantId, companyId: companyA, actorId, patch: { businessBranch: 'comercio', businessSubtype: 'varejo' },
      });
      expect((await admin.query('SELECT business_branch FROM company_settings WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA])).rows)
        .toEqual([{ business_branch: 'comercio' }]);
      expect((await admin.query('SELECT type FROM companies WHERE id = $1', [companyA])).rows).toEqual([{ type: 'commerce' }]);
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      await locker.end();
      await database.shutdown?.().catch(() => undefined);
    }
  }, 30_000);
});
