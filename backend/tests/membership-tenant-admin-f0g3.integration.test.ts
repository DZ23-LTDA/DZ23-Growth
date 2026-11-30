import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Pool } from 'pg';
import { expect, it } from 'vitest';

import { createTenantContext } from '../api/src/tenant/index.js';
import { buildTestApp } from './helpers/app.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

/**
 * F0-G3 item 3 no Postgres real: rebaixar ou suspender um admin de INQUILINO pega a mesma
 * trava por inquilino (pg_advisory_xact_lock 'dz23:membership-admins:<tenant>') da troca na
 * empresa e aplica a guarda de último admin na mesma transação.
 *
 * Empresa com exatamente dois admins efetivos:
 *   - tenantAdmin: tenant_admin no inquilino, operador na empresa (admin pela regra DEC-50);
 *   - companyAdmin: operador no inquilino, company_admin na empresa.
 * Em cada rodada, AO MESMO TEMPO: o tenantAdmin é rebaixado no inquilino (serviço) e o
 * companyAdmin é rebaixado na empresa (PATCH). Nunca ficam zero admins: uma das duas é 409.
 */
const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const jwtSecret = 'placeholder-jwt-secret-at-least-32-chars';

const g3 = {
  tenantId: randomUUID(),
  companyId: randomUUID(),
  platform: { id: randomUUID(), tenantRole: 'platform_owner', companyRole: 'platform_owner' },
  tenantAdmin: { id: randomUUID(), tenantRole: 'tenant_admin', companyRole: 'operator' },
  companyAdmin: { id: randomUUID(), tenantRole: 'operator', companyRole: 'company_admin' },
} as const;
const people = [g3.platform, g3.tenantAdmin, g3.companyAdmin];

const tenantContext = () => createTenantContext({
  identity: { tenantId: g3.tenantId },
  scope: 'tenant',
  source: 'system_operation',
  systemOperation: true,
  policy: { allowSystemOperation: true },
});

describeWithDatabase('F0-G3 item 3: último admin também no papel de inquilino (PostgreSQL)', () => {
  it('suspender o último admin de inquilino é 409; com outro admin passa', async () => {
    const context = await buildTestApp({ DATABASE_URL: databaseUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' });
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });
    try {
      await cleanup(fixtures);
      await seed(fixtures);
      // O companyAdmin deixa de ser admin: o tenantAdmin passa a ser o único da empresa.
      await fixtures.query("UPDATE company_memberships SET role = 'operator' WHERE company_id::text = $1 AND user_id::text = $2", [g3.companyId, g3.companyAdmin.id]);

      await expect(context.app.membership.updateTenantMembership(tenantContext(), {
        tenantId: g3.tenantId, actorId: g3.tenantAdmin.id, status: 'suspended',
      })).rejects.toMatchObject({ code: 'USER_LAST_ADMIN_REQUIRED', statusCode: 409 });
      expect(await tenantRow(fixtures, g3.tenantAdmin.id)).toMatchObject({ role: 'tenant_admin', status: 'active' });

      await fixtures.query("UPDATE company_memberships SET role = 'company_admin' WHERE company_id::text = $1 AND user_id::text = $2", [g3.companyId, g3.companyAdmin.id]);
      await expect(context.app.membership.updateTenantMembership(tenantContext(), {
        tenantId: g3.tenantId, actorId: g3.tenantAdmin.id, status: 'suspended',
      })).resolves.toMatchObject({ status: 'suspended' });
    } finally {
      await cleanup(fixtures).catch(() => undefined);
      await fixtures.end();
      await context.close();
    }
  });

  it('rebaixar admin de inquilino e admin de empresa ao mesmo tempo nunca deixa zero admins (um é 409)', async () => {
    const context = await buildTestApp({ DATABASE_URL: databaseUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' });
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });
    try {
      await cleanup(fixtures);
      await seed(fixtures);
      const auth = { authorization: `Bearer ${await platformToken()}` };
      for (let round = 0; round < 6; round += 1) {
        await fixtures.query("UPDATE tenant_memberships SET role = 'tenant_admin', status = 'active' WHERE tenant_id::text = $1 AND user_id::text = $2", [g3.tenantId, g3.tenantAdmin.id]);
        await fixtures.query("UPDATE company_memberships SET role = 'company_admin', status = 'active' WHERE company_id::text = $1 AND user_id::text = $2", [g3.companyId, g3.companyAdmin.id]);

        const [tenantSide, companySide] = await Promise.allSettled([
          // Defasagem variável por rodada (0 a 100 ms) só para exercitar as duas ordens de chegada;
          // o resultado não depende de tempo: a trava serializa e a segunda conta a primeira.
          staggered(round * 20).then(() => context.app.membership.updateTenantMembership(tenantContext(), { tenantId: g3.tenantId, actorId: g3.tenantAdmin.id, role: 'operator' })),
          context.app.inject({ method: 'PATCH', url: `/api/users/${g3.companyAdmin.id}/membership`, headers: auth, payload: { companyId: g3.companyId, role: 'operator' } }),
        ]);
        const tenantStatus = tenantSide.status === 'fulfilled'
          ? 200
          : (tenantSide.reason as { statusCode?: number }).statusCode;
        const companyResponse = companySide.status === 'fulfilled' ? companySide.value : undefined;
        expect(companyResponse, `rodada ${round}`).toBeDefined();
        expect([tenantStatus, companyResponse!.statusCode].sort(), `rodada ${round}: ${String(tenantSide.status === 'rejected' ? tenantSide.reason : 'ok')} | ${companyResponse!.body}`).toEqual([200, 409]);
        if (tenantStatus === 409) expect(tenantSide.status === 'rejected' && tenantSide.reason).toMatchObject({ code: 'USER_LAST_ADMIN_REQUIRED' });
        else expect(companyResponse!.json()).toMatchObject({ code: 'USER_LAST_ADMIN_REQUIRED' });
        expect(await effectiveAdmins(fixtures), `rodada ${round}`).toBe(1);
      }
    } finally {
      await cleanup(fixtures).catch(() => undefined);
      await fixtures.end();
      await context.close();
    }
  });
});

function staggered(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function tenantRow(database: Pool, userId: string) {
  const { rows } = await database.query<{ role: string; status: string }>(
    'SELECT role, status FROM tenant_memberships WHERE tenant_id::text = $1 AND user_id::text = $2', [g3.tenantId, userId],
  );
  return rows[0];
}

/** Admins efetivos da empresa pela mesma regra da guarda (vínculos ativos; DEC-50). */
async function effectiveAdmins(database: Pool): Promise<number> {
  const { rows } = await database.query<{ admins: number }>(`
    SELECT count(*)::int AS admins
      FROM company_memberships cm
      JOIN tenant_memberships tm ON tm.tenant_id = cm.tenant_id AND tm.user_id = cm.user_id
     WHERE cm.company_id::text = $1 AND cm.status = 'active' AND tm.status = 'active'
       AND (tm.role IN ('tenant_owner', 'tenant_admin')
            OR (tm.role NOT IN ('platform_owner', 'system') AND cm.role IN ('tenant_owner', 'tenant_admin', 'company_owner', 'company_admin')))
  `, [g3.companyId]);
  return rows[0]!.admins;
}

async function seed(database: Pool): Promise<void> {
  await database.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, 'active')", [g3.tenantId, `tenant-${g3.tenantId}`, 'Empresa G3']);
  await database.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [g3.companyId, g3.tenantId, `company-${g3.companyId}`, 'Empresa G3']);
  for (const person of people) {
    await database.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [person.id, `${person.id}@example.com`, 'Pessoa G3']);
    await database.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'active')", [randomUUID(), g3.tenantId, person.id, person.tenantRole]);
    await database.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')", [randomUUID(), g3.tenantId, g3.companyId, person.id, person.companyRole]);
  }
}

async function cleanup(database: Pool): Promise<void> {
  const userIds = people.map((person) => person.id);
  await database.query('DELETE FROM company_memberships WHERE tenant_id::text = $1 OR user_id::text = ANY($2::text[])', [g3.tenantId, userIds]);
  await database.query('DELETE FROM tenant_memberships WHERE tenant_id::text = $1 OR user_id::text = ANY($2::text[])', [g3.tenantId, userIds]);
  await database.query('DELETE FROM companies WHERE tenant_id::text = $1', [g3.tenantId]);
  await database.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [userIds]);
  await database.query('DELETE FROM tenants WHERE id::text = $1', [g3.tenantId]);
}

async function platformToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: g3.tenantId,
    role: 'platform_owner',
    allowedRoles: ['platform_owner'],
    allowedCompanyIds: [{ tenantId: g3.tenantId, companyId: g3.companyId }],
    isPlatformActor: true,
  } as JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject(g3.platform.id)
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode(jwtSecret));
}
