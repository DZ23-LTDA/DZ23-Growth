import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Pool } from 'pg';
import { expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

/**
 * DEC-64 (F0-G A1) no Postgres real: os vínculos vêm de tenant_memberships e
 * company_memberships sob RLS, não do repositório em memória. Só PATCH (troca de papel
 * e revogação não ocupam vaga, então não dependem de assinatura).
 */
const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const jwtSecret = 'placeholder-jwt-secret-at-least-32-chars';

const tenantId = randomUUID();
const companyId = randomUUID();
const people = {
  owner: { id: randomUUID(), tenantRole: 'tenant_owner', companyRole: 'manager', claim: 'tenant_owner' },
  adminA: { id: randomUUID(), tenantRole: 'operator', companyRole: 'company_admin', claim: 'manager' },
  adminB: { id: randomUUID(), tenantRole: 'operator', companyRole: 'company_admin', claim: 'manager' },
  operator: { id: randomUUID(), tenantRole: 'operator', companyRole: 'operator', claim: 'operator' },
} as const;
type Person = (typeof people)[keyof typeof people];

describeWithDatabase('DEC-64 member management through HTTP and PostgreSQL', () => {
  it('denies operator escalation and peer revocation; the owner can revoke an administrator', async () => {
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    });
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });
    try {
      await cleanup(fixtures);
      await seed(fixtures);

      const operatorAuth = { authorization: `Bearer ${await token(people.operator)}` };
      const operatorPromote = await context.app.inject({ method: 'PATCH', url: `/api/users/${people.operator.id}/membership`, headers: operatorAuth, payload: { role: 'company_admin' } });
      const operatorRevoke = await context.app.inject({ method: 'PATCH', url: `/api/users/${people.adminA.id}/membership`, headers: operatorAuth, payload: { status: 'revoked' } });
      expect(operatorPromote.statusCode, operatorPromote.body).toBe(403);
      expect(operatorRevoke.statusCode, operatorRevoke.body).toBe(403);
      expect(operatorRevoke.json()).toMatchObject({ code: 'USER_MANAGEMENT_FORBIDDEN' });

      const adminAuth = { authorization: `Bearer ${await token(people.adminA)}` };
      const peerRevoke = await context.app.inject({ method: 'PATCH', url: `/api/users/${people.adminB.id}/membership`, headers: adminAuth, payload: { status: 'revoked' } });
      expect(peerRevoke.statusCode, peerRevoke.body).toBe(403);
      expect(peerRevoke.json()).toMatchObject({ code: 'USER_MEMBER_RANK_PROTECTED' });
      const demoteOperator = await context.app.inject({ method: 'PATCH', url: `/api/users/${people.operator.id}/membership`, headers: adminAuth, payload: { role: 'viewer' } });
      expect(demoteOperator.statusCode, demoteOperator.body).toBe(200);

      const ownerAuth = { authorization: `Bearer ${await token(people.owner)}` };
      const ownerRevoke = await context.app.inject({ method: 'PATCH', url: `/api/users/${people.adminB.id}/membership`, headers: ownerAuth, payload: { status: 'revoked' } });
      expect(ownerRevoke.statusCode, ownerRevoke.body).toBe(200);

      const rows = await fixtures.query<{ user_id: string; role: string; status: string }>(
        'SELECT user_id::text, role, status FROM company_memberships WHERE company_id::text = $1', [companyId],
      );
      const byUser = new Map(rows.rows.map((row) => [row.user_id, row]));
      expect(byUser.get(people.adminA.id)).toMatchObject({ role: 'company_admin', status: 'active' });
      expect(byUser.get(people.adminB.id)).toMatchObject({ role: 'company_admin', status: 'revoked' });
      expect(byUser.get(people.operator.id)).toMatchObject({ role: 'viewer', status: 'active' });
    } finally {
      await cleanup(fixtures).catch(() => undefined);
      await fixtures.end();
      await context.close();
    }
  });
});

/**
 * F0-G2 itens 4 e 5: inquilino próprio, sem dono. Dois admins ativos (X e Y) e um admin de
 * empresa com vínculo de INQUILINO suspenso (Z), que não conta. O suporte (platform_owner)
 * tira X e Y AO MESMO TEMPO, em várias rodadas: só uma alteração passa, a outra é 409.
 */
const race = {
  tenantId: randomUUID(),
  companyId: randomUUID(),
  platform: { id: randomUUID(), tenantRole: 'platform_owner', companyRole: 'platform_owner', tenantStatus: 'active' },
  adminX: { id: randomUUID(), tenantRole: 'operator', companyRole: 'company_admin', tenantStatus: 'active' },
  adminY: { id: randomUUID(), tenantRole: 'operator', companyRole: 'company_admin', tenantStatus: 'active' },
  adminZ: { id: randomUUID(), tenantRole: 'operator', companyRole: 'company_admin', tenantStatus: 'suspended' },
} as const;
const racePeople = [race.platform, race.adminX, race.adminY, race.adminZ];

describeWithDatabase('F0-G2 último administrador no PostgreSQL (vínculo de inquilino e corrida)', () => {
  it('admin suspenso no inquilino não conta; duas remoções simultâneas dos dois últimos admins: só uma passa (409 na outra)', async () => {
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    });
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });
    try {
      await cleanupRace(fixtures);
      await seedRace(fixtures);
      const auth = { authorization: `Bearer ${await raceToken()}` };
      for (let round = 0; round < 5; round += 1) {
        await fixtures.query(
          "UPDATE company_memberships SET role = 'company_admin', status = 'active' WHERE company_id::text = $1 AND user_id::text = ANY($2::text[])",
          [race.companyId, [race.adminX.id, race.adminY.id]],
        );
        const [revokeX, demoteY] = await Promise.all([
          context.app.inject({ method: 'PATCH', url: `/api/users/${race.adminX.id}/membership`, headers: auth, payload: { companyId: race.companyId, status: 'revoked' } }),
          context.app.inject({ method: 'PATCH', url: `/api/users/${race.adminY.id}/membership`, headers: auth, payload: { companyId: race.companyId, role: 'operator' } }),
        ]);
        expect([revokeX.statusCode, demoteY.statusCode].sort(), `rodada ${round}: ${revokeX.body} | ${demoteY.body}`).toEqual([200, 409]);
        const loser = revokeX.statusCode === 409 ? revokeX : demoteY;
        expect(loser.json()).toMatchObject({ code: 'USER_LAST_ADMIN_REQUIRED' });
        const admins = await fixtures.query<{ count: string }>(
          "SELECT count(*) FROM company_memberships WHERE company_id::text = $1 AND user_id::text = ANY($2::text[]) AND status = 'active' AND role = 'company_admin'",
          [race.companyId, [race.adminX.id, race.adminY.id]],
        );
        expect(Number(admins.rows[0]!.count), `rodada ${round}`).toBe(1);
      }
    } finally {
      await cleanupRace(fixtures).catch(() => undefined);
      await fixtures.end();
      await context.close();
    }
  });
});

async function seedRace(database: Pool): Promise<void> {
  await database.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, 'active')", [race.tenantId, `tenant-${race.tenantId}`, 'Empresa G2']);
  await database.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [race.companyId, race.tenantId, `company-${race.companyId}`, 'Empresa G2']);
  for (const person of racePeople) {
    await database.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [person.id, `${person.id}@example.com`, 'Pessoa G2']);
    await database.query('INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), race.tenantId, person.id, person.tenantRole, person.tenantStatus]);
    await database.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')", [randomUUID(), race.tenantId, race.companyId, person.id, person.companyRole]);
  }
}

async function cleanupRace(database: Pool): Promise<void> {
  const userIds = racePeople.map((person) => person.id);
  await database.query('DELETE FROM company_memberships WHERE tenant_id::text = $1 OR user_id::text = ANY($2::text[])', [race.tenantId, userIds]);
  await database.query('DELETE FROM tenant_memberships WHERE tenant_id::text = $1 OR user_id::text = ANY($2::text[])', [race.tenantId, userIds]);
  await database.query('DELETE FROM companies WHERE tenant_id::text = $1', [race.tenantId]);
  await database.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [userIds]);
  await database.query('DELETE FROM tenants WHERE id::text = $1', [race.tenantId]);
}

async function raceToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: race.tenantId,
    role: 'platform_owner',
    allowedRoles: ['platform_owner'],
    allowedCompanyIds: [{ tenantId: race.tenantId, companyId: race.companyId }],
    isPlatformActor: true,
  } as JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject(race.platform.id)
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode(jwtSecret));
}

async function seed(database: Pool): Promise<void> {
  await database.query('INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, \'active\')', [tenantId, `tenant-${tenantId}`, 'Empresa DEC-64']);
  await database.query('INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, \'active\')', [companyId, tenantId, `company-${companyId}`, 'Empresa DEC-64']);
  for (const person of Object.values(people)) {
    await database.query('INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, \'active\')', [person.id, `${person.id}@example.com`, 'Pessoa DEC-64']);
    await database.query('INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, \'active\')', [randomUUID(), tenantId, person.id, person.tenantRole]);
    await database.query('INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, \'active\')', [randomUUID(), tenantId, companyId, person.id, person.companyRole]);
  }
}

async function cleanup(database: Pool): Promise<void> {
  const userIds = Object.values(people).map((person) => person.id);
  await database.query('DELETE FROM company_memberships WHERE tenant_id::text = $1 OR user_id::text = ANY($2::text[])', [tenantId, userIds]);
  await database.query('DELETE FROM tenant_memberships WHERE tenant_id::text = $1 OR user_id::text = ANY($2::text[])', [tenantId, userIds]);
  await database.query('DELETE FROM companies WHERE tenant_id::text = $1', [tenantId]);
  await database.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [userIds]);
  await database.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
}

async function token(person: Person): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId,
    role: person.claim,
    allowedRoles: [person.claim],
    allowedCompanyIds: [{ tenantId, companyId }],
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject(person.id)
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode(jwtSecret));
}
