import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleMembershipPersistenceClient } from '../api/src/membership/repositories/membership.database-client.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F1-FIX5 item 2.1: trocar o papel de alguém na empresa troca o perfil PRONTO junto. Se o perfil
 * gravado é o preset do papel anterior, passa a ser o preset do papel novo (rebaixar um
 * administrador para vendedor tira o acesso de administrador); perfil próprio da empresa fica.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyId = randomUUID();
const users = { admin: randomUUID(), custom: randomUUID(), adminLock: randomUUID(), other: randomUUID() };

describeWithDatabase('F1-FIX5: papel novo, perfil pronto novo (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let client: DrizzleMembershipPersistenceClient;
  let customProfile = '';

  const preset = async (key: string) => (await admin.query<{ id: string }>(
    'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, companyId, key],
  )).rows[0]!.id;
  const profileOf = async (userId: string) => (await admin.query<{ id: string | null }>(
    'SELECT access_profile_id::text AS id FROM company_memberships WHERE tenant_id = $1 AND company_id = $2 AND user_id = $3', [tenantId, companyId, userId],
  )).rows[0]!.id;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    client = new DrizzleMembershipPersistenceClient(database);
    await cleanup();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino FIX5', 'active')", [tenantId, `fix5-${tenantId}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa FIX5', 'active')", [companyId, tenantId, `fix5-${companyId}`]);
    const app = new Client({ connectionString: appUrl });
    await app.connect();
    await app.query('BEGIN');
    await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
    await app.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, companyId]);
    await app.query('COMMIT');
    await app.end();
    customProfile = (await admin.query<{ id: string }>(
      "INSERT INTO access_profiles (tenant_id, company_id, name, is_system) VALUES ($1, $2, 'Caixa da loja', false) RETURNING id::text", [tenantId, companyId],
    )).rows[0]!.id;
    const members: Array<[string, string, string]> = [
      [users.admin, 'company_admin', await preset('administrador')],
      [users.custom, 'company_admin', customProfile],
      [users.adminLock, 'company_admin', await preset('administrador')],
      [users.other, 'company_owner', await preset('dono')],
    ];
    for (const [userId, role, profileId] of members) {
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'FIX5', 'active')", [userId, `${userId}@example.com`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, userId]);
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, companyId, userId, role, profileId],
      );
    }
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(users)]);
  }

  it('rebaixar administrador (perfil = preset do papel anterior) para vendedor: perfil vira o preset Vendedor', async () => {
    expect(await profileOf(users.admin)).toBe(await preset('administrador'));
    const updated = await client.updateCompanyMembership(tenantId, companyId, users.admin, { role: 'sales' });
    expect(updated?.role).toBe('sales');
    expect(await profileOf(users.admin)).toBe(await preset('vendedor'));
  });

  it('perfil próprio da empresa fica, mesmo trocando o papel', async () => {
    await client.updateCompanyMembership(tenantId, companyId, users.custom, { role: 'sales' });
    expect(await profileOf(users.custom)).toBe(customProfile);
  });

  it('só status (sem papel): o perfil não muda', async () => {
    await client.updateCompanyMembership(tenantId, companyId, users.custom, { status: 'suspended' });
    expect(await profileOf(users.custom)).toBe(customProfile);
  });

  it('a troca que guarda o último administrador também troca o preset', async () => {
    await client.updateCompanyMembershipKeepingAdmin(tenantId, companyId, users.adminLock, { role: 'financial' }, () => undefined);
    expect(await profileOf(users.adminLock)).toBe(await preset('financeiro'));
  });

  it('perfil pronto de OUTRO papel (atribuído à mão) fica: só o preset do papel anterior é trocado', async () => {
    await admin.query('UPDATE company_memberships SET access_profile_id = $1 WHERE tenant_id = $2 AND user_id = $3', [await preset('contador'), tenantId, users.admin]);
    await client.updateCompanyMembership(tenantId, companyId, users.admin, { role: 'operator' });
    expect(await profileOf(users.admin)).toBe(await preset('contador'));
  });
});

/*
 * F1-FIX6 item 4: trocar o papel da pessoa no INQUILINO (`updateTenantMembership`) aplica a mesma
 * regra em CADA empresa do inquilino, na mesma transação: onde o perfil gravado é o preset do papel
 * anterior (ou não há perfil), passa a ser o preset do papel novo; perfil próprio fica.
 */
const tenant2 = randomUUID();
const companiesT2 = { a: randomUUID(), b: randomUUID() };
const usersT2 = { target: randomUUID(), owner: randomUUID(), custom: randomUUID() };

describeWithDatabase('F1-FIX6: papel novo no inquilino, perfil pronto novo em cada empresa (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let client: DrizzleMembershipPersistenceClient;
  let customProfileB = '';

  const preset = async (companyId: string, key: string) => (await admin.query<{ id: string }>(
    'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenant2, companyId, key],
  )).rows[0]!.id;
  const profileOf = async (companyId: string, userId: string) => (await admin.query<{ id: string | null }>(
    'SELECT access_profile_id::text AS id FROM company_memberships WHERE tenant_id = $1 AND company_id = $2 AND user_id = $3', [tenant2, companyId, userId],
  )).rows[0]!.id;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    client = new DrizzleMembershipPersistenceClient(database);
    await cleanup();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino FIX6', 'active')", [tenant2, `fix6-${tenant2}`]);
    for (const companyId of Object.values(companiesT2)) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa FIX6', 'active')", [companyId, tenant2, `fix6-${companyId}`]);
      const app = new Client({ connectionString: appUrl });
      await app.connect();
      await app.query('BEGIN');
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenant2, companyId]);
      await app.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenant2, companyId]);
      await app.query('COMMIT');
      await app.end();
    }
    customProfileB = (await admin.query<{ id: string }>(
      "INSERT INTO access_profiles (tenant_id, company_id, name, is_system) VALUES ($1, $2, 'Gerente da loja B', false) RETURNING id::text", [tenant2, companiesT2.b],
    )).rows[0]!.id;
    const tenantRoles: Array<[string, string]> = [[usersT2.target, 'tenant_admin'], [usersT2.owner, 'tenant_owner'], [usersT2.custom, 'tenant_admin']];
    for (const [userId, role] of tenantRoles) {
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'FIX6', 'active')", [userId, `${userId}@example.com`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'active')", [randomUUID(), tenant2, userId, role]);
    }
    // target: administrador do inquilino; nas duas empresas o perfil é o preset Administrador
    // (papel na empresa A: vendedor; na B: financeiro). custom: administrador do inquilino, sem
    // perfil na A e com perfil próprio na B. owner: dono do inquilino (guarda de último admin).
    const members: Array<[string, string, string, string | null]> = [
      [usersT2.target, companiesT2.a, 'sales', await preset(companiesT2.a, 'administrador')],
      [usersT2.target, companiesT2.b, 'financial', await preset(companiesT2.b, 'administrador')],
      [usersT2.owner, companiesT2.a, 'company_owner', await preset(companiesT2.a, 'dono')],
      [usersT2.owner, companiesT2.b, 'company_owner', await preset(companiesT2.b, 'dono')],
      [usersT2.custom, companiesT2.a, 'operator', null],
      [usersT2.custom, companiesT2.b, 'operator', customProfileB],
    ];
    for (const [userId, companyId, role, profileId] of members) {
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenant2, companyId, userId, role, profileId],
      );
    }
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenant2]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenant2]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenant2]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenant2]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenant2]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(usersT2)]);
  }

  it('rebaixar o administrador do inquilino troca o preset em cada empresa pelo do papel na empresa', async () => {
    const updated = await client.updateTenantMembership(tenant2, usersT2.target, { role: 'operator' });
    expect(updated?.role).toBe('operator');
    expect(await profileOf(companiesT2.a, usersT2.target)).toBe(await preset(companiesT2.a, 'vendedor'));
    expect(await profileOf(companiesT2.b, usersT2.target)).toBe(await preset(companiesT2.b, 'financeiro'));
  });

  it('promover a administrador do inquilino volta ao preset Administrador nas duas empresas', async () => {
    await client.updateTenantMembership(tenant2, usersT2.target, { role: 'tenant_admin' });
    expect(await profileOf(companiesT2.a, usersT2.target)).toBe(await preset(companiesT2.a, 'administrador'));
    expect(await profileOf(companiesT2.b, usersT2.target)).toBe(await preset(companiesT2.b, 'administrador'));
  });

  it('perfil próprio da empresa fica; empresa sem perfil recebe o preset do papel novo', async () => {
    await client.updateTenantMembership(tenant2, usersT2.custom, { role: 'operator' });
    expect(await profileOf(companiesT2.b, usersT2.custom)).toBe(customProfileB);
    expect(await profileOf(companiesT2.a, usersT2.custom)).toBe(await preset(companiesT2.a, 'atendente'));
  });

  it('só status (sem papel): o perfil não muda', async () => {
    const before = await profileOf(companiesT2.a, usersT2.target);
    await client.updateTenantMembership(tenant2, usersT2.target, { status: 'active' });
    expect(await profileOf(companiesT2.a, usersT2.target)).toBe(before);
  });

  it('a transação continua no escopo do inquilino depois da troca (sem empresa presa na sessão)', async () => {
    await client.updateTenantMembership(tenant2, usersT2.target, { role: 'tenant_admin' });
    // Uma leitura seguinte no escopo do inquilino ainda vê os vínculos das duas empresas.
    const companies = await database.withTenantReadScope(tenant2, async (transaction) => {
      const result = await (transaction as unknown as { execute(query: unknown): Promise<{ rows: Array<{ company_id: string }> }> })
        .execute(sql`SELECT company_id::text AS company_id FROM company_memberships WHERE user_id::text = ${usersT2.target} ORDER BY company_id`);
      return result.rows.map((row) => row.company_id);
    });
    expect(companies).toEqual([companiesT2.a, companiesT2.b].sort());
  });

  it('se a troca de papel for recusada (último administrador), nenhum perfil muda', async () => {
    await admin.query("UPDATE company_memberships SET status = 'suspended' WHERE tenant_id = $1 AND company_id = $2 AND user_id <> $3", [tenant2, companiesT2.a, usersT2.target]);
    const beforeA = await profileOf(companiesT2.a, usersT2.target);
    const beforeB = await profileOf(companiesT2.b, usersT2.target);
    await expect(client.updateTenantMembership(tenant2, usersT2.target, { role: 'operator' })).rejects.toThrow();
    expect(await profileOf(companiesT2.a, usersT2.target)).toBe(beforeA);
    expect(await profileOf(companiesT2.b, usersT2.target)).toBe(beforeB);
    await admin.query("UPDATE company_memberships SET status = 'active' WHERE tenant_id = $1 AND company_id = $2", [tenant2, companiesT2.a]);
  });
});
