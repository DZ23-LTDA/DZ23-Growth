import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { reassignMemberPresetAfterRoleChange } from '../api/src/access-control/access.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleMembershipPersistenceClient } from '../api/src/membership/repositories/membership.database-client.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F1-FIX12 item 4 (auditoria do F1-FIX9 item 6), no Postgres real como dz23_app (RLS ligada):
 * a troca de papel numa empresa SEM os perfis prontos (empresa antiga, provisionamento que falhou)
 * chama dz23_private.provision_company_access_presets DENTRO da transação da troca e liga o perfil
 * pronto do papel novo:
 *   - troca na empresa (withTenantScope: dz23.company_id = a empresa);
 *   - troca no inquilino (withTenantReadScope + set_config da empresa só durante a troca dela), com
 *     uma empresa provisionada e outra não;
 *   - falha depois do provisionamento desfaz tudo, inclusive os perfis criados.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companies = { bare: randomUUID(), provisioned: randomUUID(), bareTenant: randomUUID(), rollback: randomUUID() };
const users = { companySwitch: randomUUID(), tenantSwitch: randomUUID(), owner: randomUUID(), lastAdmin: randomUUID() };

describeWithDatabase('F1-FIX12: troca de papel provisiona os perfis prontos na mesma transação (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let client: DrizzleMembershipPersistenceClient;

  const presetCount = async (companyId: string) => Number((await admin.query<{ total: string }>(
    'SELECT count(*) AS total FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system', [tenantId, companyId],
  )).rows[0]!.total);
  const preset = async (companyId: string, key: string) => (await admin.query<{ id: string }>(
    'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, companyId, key],
  )).rows[0]?.id;
  const profileOf = async (companyId: string, userId: string) => (await admin.query<{ id: string | null }>(
    'SELECT access_profile_id::text AS id FROM company_memberships WHERE tenant_id = $1 AND company_id = $2 AND user_id = $3', [tenantId, companyId, userId],
  )).rows[0]!.id;

  async function provisionAsApp(companyId: string): Promise<void> {
    const app = new Client({ connectionString: appUrl });
    await app.connect();
    await app.query('BEGIN');
    await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
    await app.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, companyId]);
    await app.query('COMMIT');
    await app.end();
  }

  async function member(userId: string, companyId: string, role: string, profileId: string | null): Promise<void> {
    await admin.query(
      "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
      [randomUUID(), tenantId, companyId, userId, role, profileId],
    );
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    client = new DrizzleMembershipPersistenceClient(database);
    await cleanup();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino FIX12', 'active')", [tenantId, `fix12-${tenantId}`]);
    for (const companyId of Object.values(companies)) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa FIX12', 'active')", [companyId, tenantId, `fix12-${companyId}`]);
    }
    await provisionAsApp(companies.provisioned);
    const tenantRoles: Array<[string, string]> = [
      [users.companySwitch, 'operator'],
      [users.tenantSwitch, 'tenant_admin'],
      [users.owner, 'tenant_owner'],
      [users.lastAdmin, 'operator'],
    ];
    for (const [userId, role] of tenantRoles) {
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'FIX12', 'active')", [userId, `${userId}@example.com`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'active')", [randomUUID(), tenantId, userId, role]);
    }
    // Empresas "bare", "bareTenant" e "rollback" nunca foram provisionadas: nenhum perfil pronto.
    await member(users.companySwitch, companies.bare, 'company_admin', null);
    await member(users.tenantSwitch, companies.provisioned, 'sales', await preset(companies.provisioned, 'administrador') ?? null);
    await member(users.tenantSwitch, companies.bareTenant, 'financial', null);
    await member(users.owner, companies.provisioned, 'company_owner', await preset(companies.provisioned, 'dono') ?? null);
    await member(users.owner, companies.bareTenant, 'company_owner', null);
    await member(users.lastAdmin, companies.rollback, 'company_admin', null);
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profile_grants WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(users)]);
  }

  it('o app roda como dz23_app (RLS valendo) e a empresa antiga não tem perfis prontos', async () => {
    const app = new Client({ connectionString: appUrl });
    await app.connect();
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    await app.end();
    expect(await presetCount(companies.bare)).toBe(0);
  });

  it('troca na empresa sem perfis prontos: provisiona na transação da troca e liga o perfil pronto do papel novo', async () => {
    const updated = await client.updateCompanyMembership(tenantId, companies.bare, users.companySwitch, { role: 'sales' });
    expect(updated?.role).toBe('sales');
    expect(await presetCount(companies.bare)).toBe(11); // F5-A1: 11 perfis prontos (8 até a F4)
    expect(await profileOf(companies.bare, users.companySwitch)).toBe(await preset(companies.bare, 'vendedor'));
  });

  it('troca no inquilino: provisiona só a empresa que faltava, no escopo dela, e liga o perfil pronto em cada empresa', async () => {
    const before = await presetCount(companies.provisioned);
    const updated = await client.updateTenantMembership(tenantId, users.tenantSwitch, { role: 'operator' });
    expect(updated?.role).toBe('operator');
    expect(await presetCount(companies.provisioned)).toBe(before);
    expect(await presetCount(companies.bareTenant)).toBe(11); // F5-A1: 11 perfis prontos (8 até a F4)
    expect(await profileOf(companies.provisioned, users.tenantSwitch)).toBe(await preset(companies.provisioned, 'vendedor'));
    expect(await profileOf(companies.bareTenant, users.tenantSwitch)).toBe(await preset(companies.bareTenant, 'financeiro'));
  });

  it('falha depois do provisionamento: a transação da troca volta inteira, inclusive os perfis criados', async () => {
    await expect(database.withTenantScope({ tenantId, companyId: companies.rollback }, async (transaction) => {
      await (transaction as unknown as { execute(query: unknown): Promise<unknown> }).execute(sql`
        UPDATE company_memberships SET role = 'sales' WHERE tenant_id = ${tenantId} AND company_id = ${companies.rollback} AND user_id::text = ${users.lastAdmin}
      `);
      await reassignMemberPresetAfterRoleChange(transaction, {
        tenantId, companyId: companies.rollback, userId: users.lastAdmin, previousPresetKey: 'administrador',
      });
      // Dentro da transação o perfil pronto já existe e está ligado.
      const linked = await (transaction as unknown as { execute(query: unknown): Promise<{ rows: Array<{ preset_key: string }> }> }).execute(sql`
        SELECT profile.preset_key FROM company_memberships AS membership JOIN access_profiles AS profile ON profile.id = membership.access_profile_id
         WHERE membership.tenant_id = ${tenantId} AND membership.company_id = ${companies.rollback} AND membership.user_id::text = ${users.lastAdmin}
      `);
      expect(linked.rows).toEqual([{ preset_key: 'vendedor' }]);
      throw new Error('falha depois da troca');
    })).rejects.toThrow('falha depois da troca');
    expect(await presetCount(companies.rollback)).toBe(0);
    expect((await admin.query('SELECT role, access_profile_id FROM company_memberships WHERE tenant_id = $1 AND company_id = $2', [tenantId, companies.rollback])).rows)
      .toEqual([{ role: 'company_admin', access_profile_id: null }]);
  });
});
