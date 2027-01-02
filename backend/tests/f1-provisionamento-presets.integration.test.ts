import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { DrizzleBillingProvisioningRepository } from '../api/src/billing/provisioning/provisioning.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzlePlatformOwnerRepository } from '../api/src/platform/initial-owner/drizzle-platform-owner.repository.js';
import { PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F1-C3 no Postgres real (migração 20261201160000_f1_provisionamento_presets.sql), banco descartável
 * dz23_f1_c3, como dz23_app:
 *   - provision_company_access_presets grava os perfis e as concessões de presets.ts (8 perfis e 90 concessões na F1; 11 perfis desde a F5-A1), é
 *     idempotente e funciona dentro e fora de SAVEPOINT;
 *   - recusa empresa que não é do inquilino informado (F2-A2: não lê mais a sessão); PUBLIC não executa;
 *   - contorno da auditoria do FIX1: UPDATE updated_at e depois INSERT de concessão em perfil pronto
 *     é recusado; escopo de perfil pronto também; o app não cria perfil marcado como pronto;
 *   - empresa criada pelo provisionamento (checkout) e pelo dono inicial da plataforma nasce com os
 *     11 perfis (8 até a F4), e o vínculo do dono aponta para o perfil "dono".
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companies = { plain: randomUUID(), savepoint: randomUUID(), other: randomUUID(), bypass: randomUUID() };
const totalGrants = PRESET_PROFILE_KEYS.reduce((sum, key) => sum + PRESET_PROFILES[key].grants.length, 0);

type PgError = { code?: string; message?: string };

describeWithDatabase('F1-C3: provisionamento dos perfis prontos no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    await cleanup();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino C3', 'active')", [tenantId, `tenant-c3-${tenantId}`]);
    for (const company of Object.values(companies)) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status, type) VALUES ($1, $2, $3, 'Empresa C3', 'active', 'services')", [company, tenantId, `company-c3-${company}`]);
    }
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM workspaces WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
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

  async function counts(companyId: string): Promise<{ presets: number; grants: number }> {
    const { rows } = await admin.query<{ presets: string; grants: string }>(
      `SELECT (SELECT count(*) FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system) AS presets,
              (SELECT count(*) FROM access_profile_grants WHERE tenant_id = $1 AND company_id = $2) AS grants`,
      [tenantId, companyId],
    );
    return { presets: Number(rows[0]!.presets), grants: Number(rows[0]!.grants) };
  }

  const provision = (companyId: string) => app.query<{ created: number }>(
    'SELECT dz23_private.provision_company_access_presets($1, $2) AS created', [tenantId, companyId],
  );

  it('o app roda como dz23_app e PUBLIC não executa a função', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const { rows } = await admin.query(
      "SELECT has_function_privilege('public', 'dz23_private.provision_company_access_presets(text, text)', 'EXECUTE') AS pub",
    );
    expect(rows).toEqual([{ pub: false }]);
  });

  it('fora de SAVEPOINT: grava os 11 perfis e as concessões de presets.ts; chamar de novo não duplica', async () => {
    const first = await asApp(companies.plain, () => provision(companies.plain), true);
    expect(first.rows[0]!.created).toBe(11); // F5-A1: 11 perfis prontos (8 até a F4)
    expect(await counts(companies.plain)).toEqual({ presets: 11, grants: totalGrants });
    const again = await asApp(companies.plain, () => provision(companies.plain), true);
    expect(again.rows[0]!.created).toBe(0);
    expect(await counts(companies.plain)).toEqual({ presets: 11, grants: totalGrants });
    const { rows } = await admin.query<{ preset_key: string; resource: string; actions: string[]; own_only: boolean }>(
      `SELECT profile.preset_key, grants.resource, grants.actions, grants.own_only
         FROM access_profile_grants AS grants JOIN access_profiles AS profile ON profile.id = grants.profile_id
        WHERE profile.tenant_id = $1 AND profile.company_id = $2 AND profile.preset_key = 'vendedor' ORDER BY grants.resource`,
      [tenantId, companies.plain],
    );
    expect(rows).toEqual(PRESET_PROFILES.vendedor.grants
      .map((grant) => ({ preset_key: 'vendedor', resource: grant.resource, actions: [...grant.actions], own_only: grant.ownOnly }))
      .sort((left, right) => left.resource.localeCompare(right.resource)));
  });

  it('dentro de SAVEPOINT também funciona', async () => {
    await asApp(companies.savepoint, async () => {
      await app.query('SAVEPOINT empresa_nova');
      await provision(companies.savepoint);
      await app.query('RELEASE SAVEPOINT empresa_nova');
    }, true);
    expect(await counts(companies.savepoint)).toEqual({ presets: 11, grants: totalGrants });
  });

  // F2-A2 (20261202000100): a função deixou de ler dz23.tenant_id/company_id (o dz23_app define essas
  // variáveis); agora confere que a empresa é do inquilino PASSADO. Caso entre inquilinos em
  // f2-recursos-de-acesso.integration.test.ts.
  it('empresa que não é do inquilino informado: recusa', async () => {
    const error = await errorOf(asApp(companies.plain, () => app.query(
      'SELECT dz23_private.provision_company_access_presets($1, $2) AS created', [randomUUID(), companies.other],
    )));
    expect(error).toMatchObject({ code: '42501', message: 'ACCESS_PRESETS_SCOPE_MISMATCH' });
    expect(await counts(companies.other)).toEqual({ presets: 0, grants: 0 });
  });

  it('contorno do FIX1: UPDATE updated_at e depois INSERT de concessão em perfil pronto é recusado', async () => {
    await asApp(companies.bypass, () => provision(companies.bypass), true);
    const { rows } = await admin.query<{ id: string }>(
      "SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND preset_key = 'vendedor'", [tenantId, companies.bypass],
    );
    const vendedor = rows[0]!.id;
    const error = await errorOf(asApp(companies.bypass, async () => {
      await app.query('UPDATE access_profiles SET updated_at = now() WHERE id = $1', [vendedor]);
      await app.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'audit', ARRAY['view'])",
        [vendedor, tenantId, companies.bypass],
      );
    }));
    expect(error).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });
    // Caso 2 do coordenador: o mesmo UPDATE updated_at e depois UPDATE de concessão existente.
    const update = await errorOf(asApp(companies.bypass, async () => {
      await app.query('UPDATE access_profiles SET updated_at = now() WHERE id = $1', [vendedor]);
      await app.query(
        "UPDATE access_profile_grants SET actions = ARRAY['view','create','edit','delete'] WHERE profile_id = $1 AND resource = 'customers'", [vendedor],
      );
    }));
    expect(update).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });
    expect(await counts(companies.bypass)).toEqual({ presets: 11, grants: totalGrants });
  });

  it('escopo em perfil pronto é recusado; em perfil próprio, aceito', async () => {
    const { rows } = await admin.query<{ id: string }>(
      "SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND preset_key = 'financeiro'", [tenantId, companies.bypass],
    );
    const error = await errorOf(asApp(companies.bypass, () => app.query(
      "INSERT INTO access_profile_scopes (profile_id, tenant_id, company_id, scope_type, scope_id) VALUES ($1, $2, $3, 'bank_account', 'ba1')",
      [rows[0]!.id, tenantId, companies.bypass],
    )));
    expect(error).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_SCOPES_IMMUTABLE' });
    // UPDATE e DELETE: escopo de preset que só o dono da tabela (migrador) consegue gravar.
    await admin.query(
      "INSERT INTO access_profile_scopes (profile_id, tenant_id, company_id, scope_type, scope_id) VALUES ($1, $2, $3, 'cost_center', 'cc-migrador')",
      [rows[0]!.id, tenantId, companies.bypass],
    );
    const update = await errorOf(asApp(companies.bypass, async () => {
      await app.query('UPDATE access_profiles SET updated_at = now() WHERE id = $1', [rows[0]!.id]);
      await app.query("UPDATE access_profile_scopes SET scope_id = 'cc-outro' WHERE profile_id = $1", [rows[0]!.id]);
    }));
    expect(update).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_SCOPES_IMMUTABLE' });
    const remove = await errorOf(asApp(companies.bypass, () => app.query('DELETE FROM access_profile_scopes WHERE profile_id = $1', [rows[0]!.id])));
    expect(remove).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_SCOPES_IMMUTABLE' });
    const kept = await admin.query<{ scope_id: string }>('SELECT scope_id FROM access_profile_scopes WHERE profile_id = $1', [rows[0]!.id]);
    expect(kept.rows).toEqual([{ scope_id: 'cc-migrador' }]);
    await admin.query('DELETE FROM access_profile_scopes WHERE profile_id = $1', [rows[0]!.id]);
    await asApp(companies.bypass, async () => {
      const custom = await app.query<{ id: string }>(
        "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Caixa da conta 1') RETURNING id::text", [tenantId, companies.bypass],
      );
      const inserted = await app.query(
        "INSERT INTO access_profile_scopes (profile_id, tenant_id, company_id, scope_type, scope_id) VALUES ($1, $2, $3, 'bank_account', 'ba1')",
        [custom.rows[0]!.id, tenantId, companies.bypass],
      );
      expect(inserted.rowCount).toBe(1);
    });
  });

  it('o app não cria perfil marcado como pronto', async () => {
    const error = await errorOf(asApp(companies.other, () => app.query(
      "INSERT INTO access_profiles (tenant_id, company_id, name, preset_key, is_system) VALUES ($1, $2, 'Dono', 'dono', true)", [tenantId, companies.other],
    )));
    expect(error).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_IMMUTABLE' });
  });

  it('empresa criada pelo provisionamento do checkout nasce com os 11 perfis e o dono ligado ao perfil "dono"', async () => {
    const repository = new DrizzleBillingProvisioningRepository(database);
    const userId = randomUUID();
    await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'Dono C3', 'active')", [userId, `${userId}@example.com`]);
    const company = await repository.withProvisioningLock({ ownerEmail: `${userId}@example.com`, checkoutSessionId: `cs_${userId}` }, async (locked) => {
      const created = await locked.createCompany({ tenantId, slug: `c3-checkout-${userId.slice(0, 8)}`, name: 'Empresa do checkout' });
      await locked.ensureTenantMembership({ tenantId, userId, role: 'tenant_owner' });
      await locked.ensureCompanyMembership({ tenantId, companyId: created.id, userId, role: 'tenant_owner' });
      return created;
    });
    expect(await counts(company.id)).toEqual({ presets: 11, grants: totalGrants });
    const { rows } = await admin.query<{ preset_key: string }>(
      `SELECT profile.preset_key FROM company_memberships AS membership
         JOIN access_profiles AS profile ON profile.id = membership.access_profile_id
        WHERE membership.company_id = $1 AND membership.user_id::text = $2`,
      [company.id, userId],
    );
    expect(rows).toEqual([{ preset_key: 'dono' }]);
  });

  it('o envio do primeiro acesso tem um dono por vez, e quem já entrou continua com o cadastro concluído', async () => {
    const repository = new DrizzleBillingProvisioningRepository(database);
    const id = randomUUID();
    const scope = { id, tenantId, companyId: companies.plain };
    const inicio = Date.now();
    const reservar = (minuto: number) => repository.claimFirstAccessEmail({
      ...scope, setupTokenHash: randomUUID(), setupTokenExpiresAt: new Date(inicio + 3_600_000), now: new Date(inicio + minuto * 60_000), staleBefore: new Date(inicio + (minuto - 1) * 60_000),
    });
    const estado = async () => (await admin.query('SELECT status, email_status, error_code, setup_token_hash FROM billing_onboarding_requests WHERE id = $1', [id])).rows[0] as Record<string, unknown>;
    await admin.query(`INSERT INTO billing_onboarding_requests (id, checkout_session_id, owner_email, owner_name, company_name, tenant_slug, company_slug, plan_code, interval, status, tenant_id, company_id)
      VALUES ($1, $2, $3, 'Pessoa', 'Empresa', 'e', 'e', 'starter', 'monthly', 'provisioned', $4, $5)`, [id, `cs_${id}`, `${id}@example.com`, tenantId, companies.plain]);
    try {
      const reservas = (await Promise.all(Array.from({ length: 6 }, () => reservar(0)))).filter((item) => item !== undefined);
      expect(reservas).toHaveLength(1);
      expect(await reservar(0.5)).toBeUndefined();
      expect(await repository.claimFirstAccessEmail({ ...scope, tenantId: randomUUID(), setupTokenHash: 'x', setupTokenExpiresAt: new Date(), now: new Date(), staleBefore: new Date(inicio + 9e6) })).toBeUndefined();

      // O envio que caiu no meio é retomado com outro link; o resultado atrasado do primeiro não vale mais.
      const segunda = (await reservar(2))!;
      await repository.finishFirstAccessEmail({ ...scope, setupTokenHash: reservas[0]!.setupTokenHash!, now: new Date(), emailStatus: 'sent' });
      expect(await estado()).toMatchObject({ status: 'provisioned', email_status: 'sending', setup_token_hash: segunda.setupTokenHash });
      await repository.finishFirstAccessEmail({ ...scope, setupTokenHash: segunda.setupTokenHash!, now: new Date(), emailStatus: 'failed', errorCode: 'EMAIL_PROVIDER_FAILED' });
      expect(await estado()).toMatchObject({ status: 'provisioned', email_status: 'failed', error_code: 'EMAIL_PROVIDER_FAILED' });

      const terceira = (await reservar(2))!;
      await repository.markOnboardingCompleted({ ...scope, consumedAt: new Date() });
      await repository.finishFirstAccessEmail({ ...scope, setupTokenHash: terceira.setupTokenHash!, now: new Date(), emailStatus: 'sent' });
      expect(await estado()).toMatchObject({ status: 'completed', email_status: 'sent', error_code: null });
      expect(await reservar(99)).toBeUndefined();
    } finally {
      await admin.query('DELETE FROM billing_onboarding_requests WHERE id = $1', [id]);
    }
  });

  it('empresa criada pelo dono inicial da plataforma nasce com os 11 perfis', async () => {
    const repository = new DrizzlePlatformOwnerRepository(database);
    const company = await repository.createCompany({ tenantId, slug: `c3-plataforma-${randomUUID().slice(0, 8)}`, name: 'Empresa da plataforma' });
    expect(await counts(company.id)).toEqual({ presets: 11, grants: totalGrants });
  });
});
