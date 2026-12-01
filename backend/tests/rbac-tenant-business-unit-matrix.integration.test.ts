import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { buildTestApp } from './helpers/app.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';

import type { MembershipRole } from '../api/src/membership/index.js';
import type { ActorRole } from '../api/src/security/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { PoolClient } from 'pg';

const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const jwtSecret = 'placeholder-jwt-secret-at-least-32-chars';

const scopeA = {
  tenantId: '91a00000-0000-4000-8000-000000000001',
  companyId: '92a00000-0000-4000-8000-000000000001',
};
const scopeB = {
  tenantId: '91a00000-0000-4000-8000-000000000002',
  companyId: '92a00000-0000-4000-8000-000000000002',
  userId: '93a00000-0000-4000-8000-000000000099',
};
const unitA = '94a00000-0000-4000-8000-000000000001';
const unitAForbidden = '94a00000-0000-4000-8000-000000000002';
const unitB = '94a00000-0000-4000-8000-000000000003';

type RoleCase = {
  membershipRole: MembershipRole;
  actorRole: ActorRole;
  userId: string;
  canWrite: boolean;
};

const roleCases: readonly RoleCase[] = [
  { membershipRole: 'platform_owner', actorRole: 'platform_owner', userId: '93a00000-0000-4000-8000-000000000001', canWrite: true },
  { membershipRole: 'tenant_owner', actorRole: 'tenant_owner', userId: '93a00000-0000-4000-8000-000000000002', canWrite: true },
  { membershipRole: 'tenant_admin', actorRole: 'tenant_admin', userId: '93a00000-0000-4000-8000-000000000003', canWrite: true },
  { membershipRole: 'company_owner', actorRole: 'manager', userId: '93a00000-0000-4000-8000-000000000004', canWrite: true },
  { membershipRole: 'company_admin', actorRole: 'manager', userId: '93a00000-0000-4000-8000-000000000005', canWrite: true },
  { membershipRole: 'manager', actorRole: 'manager', userId: '93a00000-0000-4000-8000-000000000006', canWrite: true },
  { membershipRole: 'operator', actorRole: 'operator', userId: '93a00000-0000-4000-8000-000000000007', canWrite: true },
  { membershipRole: 'viewer', actorRole: 'viewer', userId: '93a00000-0000-4000-8000-000000000008', canWrite: false },
  { membershipRole: 'lawyer', actorRole: 'operator', userId: '93a00000-0000-4000-8000-000000000009', canWrite: true },
  { membershipRole: 'accountant', actorRole: 'operator', userId: '93a00000-0000-4000-8000-000000000010', canWrite: true },
] as const;

const records = {
  tasks: {
    allowed: '95a00000-0000-4000-8000-000000000001',
    forbiddenUnit: '95a00000-0000-4000-8000-000000000002',
    foreignTenant: '95a00000-0000-4000-8000-000000000003',
  },
  calendar: {
    allowed: '95a00000-0000-4000-8000-000000000004',
    forbiddenUnit: '95a00000-0000-4000-8000-000000000005',
    foreignTenant: '95a00000-0000-4000-8000-000000000006',
  },
  inventory: {
    allowed: '95a00000-0000-4000-8000-000000000007',
    forbiddenUnit: '95a00000-0000-4000-8000-000000000008',
    foreignTenant: '95a00000-0000-4000-8000-000000000009',
  },
} as const;

describeWithDatabase('minimum RBAC, tenant and Business Unit HTTP matrix', () => {
  it('enforces normalized roles, aliases, tenant boundaries and Business Unit visibility without external mutations', async () => {
    const moduleAccess = new InMemoryWorkspaceModuleAccessService();
    for (const moduleId of ['calendar', 'inventory'] as const) {
      moduleAccess.enable(scopeA, moduleId);
      moduleAccess.enable(scopeB, moduleId);
    }
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    }, { moduleAccess });
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });
    // F1-C3: esta matriz prova RBAC grosso, inquilino e unidade. O perfil de acesso fino (que por
    // padrão deixaria atendente/contador sem estoque ou agenda) fica aberto nos três recursos lidos
    // aqui; a matriz dos perfis prontos é testada em workspace-records-access*.test.ts.
    vi.spyOn(context.app.access.repository, 'findMemberProfile').mockResolvedValue({
      id: 'perfil-matriz-rbac', name: 'Matriz RBAC', presetKey: null, isSystem: false,
      // F1-FIX13: o atendimento (`/api/inbox/channels/health`) também decide pelo perfil; fica aberto aqui.
      // F1-FIX14: o catálogo de ferramentas dos agentes (`/api/agent-tools/registry`) exige sofia.view.
      grants: (['tasks', 'calendar', 'inventory', 'inbox', 'sofia'] as const).map((resource) => ({ resource, actions: ['view', 'create', 'edit', 'delete'], ownOnly: false })),
      scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    });

    try {
      await cleanupFixtures(fixtures);
      await seedFixtures(fixtures);

      for (const roleCase of roleCases) {
        const headers = { authorization: `Bearer ${await token(roleCase, scopeA, unitA)}` };
        const ownReads = await Promise.all([
          context.app.inject({ method: 'GET', url: '/api/users', headers }),
          context.app.inject({ method: 'GET', url: `/api/tasks?companyId=${scopeA.companyId}`, headers }),
          context.app.inject({ method: 'GET', url: `/api/calendar?companyId=${scopeA.companyId}`, headers }),
          context.app.inject({ method: 'GET', url: `/api/inventory?companyId=${scopeA.companyId}`, headers }),
          context.app.inject({ method: 'GET', url: `/api/business-units?companyId=${scopeA.companyId}`, headers }),
          context.app.inject({ method: 'GET', url: '/api/whatsapp/status', headers }),
          context.app.inject({ method: 'GET', url: `/api/inbox/channels/health?companyId=${scopeA.companyId}`, headers }),
          context.app.inject({ method: 'GET', url: `/api/agent-tools/registry?companyId=${scopeA.companyId}`, headers }),
        ]);

        for (const response of ownReads.slice(0, 7)) {
          expect(response.statusCode, `${roleCase.membershipRole}: ${response.body}`).toBe(200);
        }
        expect(ownReads[7]?.statusCode, `${roleCase.membershipRole}: ${ownReads[7]?.body}`).toBe(roleCase.canWrite ? 200 : 403);

        expect(ownReads[0]?.json().data.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: roleCase.userId }),
        ]));
        expect(JSON.stringify(ownReads[0]?.json())).not.toContain(scopeB.userId);
        for (const [index, resource] of ['tasks', 'calendar', 'inventory'].entries()) {
          const response = ownReads[index + 1]!;
          expect(response.json().data.items.map((item: { id: string }) => item.id), roleCase.membershipRole)
            .toEqual([records[resource as keyof typeof records].allowed]);
          expect(JSON.stringify(response.json())).not.toContain(records[resource as keyof typeof records].forbiddenUnit);
          expect(JSON.stringify(response.json())).not.toContain(records[resource as keyof typeof records].foreignTenant);
        }
        const whatsAppPayload = JSON.stringify(ownReads[5]?.json());
        expect(whatsAppPayload).not.toContain(scopeB.tenantId);
        expect(whatsAppPayload).not.toContain(scopeB.companyId);
        expect(ownReads[5]?.json().data.meta.required.accessToken).toBeTypeOf('boolean');
        expect(ownReads[5]?.json().data.evolution.required.apiKey).toBeTypeOf('boolean');
        expect(whatsAppPayload).not.toContain(headers.authorization.slice('Bearer '.length));

        const foreignCompanyReads = await Promise.all([
          context.app.inject({ method: 'GET', url: `/api/users/${scopeB.userId}`, headers }),
          context.app.inject({ method: 'GET', url: `/api/tasks?companyId=${scopeB.companyId}`, headers }),
          context.app.inject({ method: 'GET', url: `/api/calendar?companyId=${scopeB.companyId}`, headers }),
          context.app.inject({ method: 'GET', url: `/api/inventory?companyId=${scopeB.companyId}`, headers }),
          context.app.inject({ method: 'GET', url: `/api/business-units?companyId=${scopeB.companyId}`, headers }),
          context.app.inject({ method: 'GET', url: `/api/inbox/channels/health?companyId=${scopeB.companyId}`, headers }),
          context.app.inject({ method: 'GET', url: `/api/agent-tools/registry?companyId=${scopeB.companyId}`, headers }),
        ]);
        for (const response of foreignCompanyReads) {
          expect(response.statusCode, `${roleCase.membershipRole}: ${response.body}`).toBe(403);
          expect(JSON.stringify(response.json())).not.toContain(records.tasks.foreignTenant);
        }

        const forgedWhatsAppScope = await context.app.inject({
          method: 'GET',
          url: '/api/whatsapp/status',
          headers: {
            authorization: `Bearer ${await token(roleCase, { tenantId: scopeA.tenantId, companyId: scopeB.companyId }, unitB)}`,
          },
        });
        expect(forgedWhatsAppScope.statusCode, `${roleCase.membershipRole}: ${forgedWhatsAppScope.body}`).toBe(401);

        for (const [resource, ids] of Object.entries(records)) {
          const forbiddenUnitRead = await context.app.inject({
            method: 'GET',
            url: `/api/${resource}/${ids.forbiddenUnit}?companyId=${scopeA.companyId}`,
            headers,
          });
          expect(forbiddenUnitRead.statusCode, `${roleCase.membershipRole}/${resource}: ${forbiddenUnitRead.body}`).toBe(403);
        }
      }

      const foreignHeaders = {
        authorization: `Bearer ${await token({
          membershipRole: 'manager',
          actorRole: 'manager',
          userId: scopeB.userId,
          canWrite: true,
        }, scopeB, unitB)}`,
      };
      const foreignWhatsApp = await context.app.inject({ method: 'GET', url: '/api/whatsapp/status', headers: foreignHeaders });
      expect(foreignWhatsApp.statusCode, foreignWhatsApp.body).toBe(200);
      expect(JSON.stringify(foreignWhatsApp.json())).not.toContain(scopeA.tenantId);
      expect(JSON.stringify(foreignWhatsApp.json())).not.toContain(scopeA.companyId);
    } finally {
      await context.close();
      await cleanupFixtures(fixtures);
      await fixtures.end();
    }
  }, 240_000);
});

async function seedFixtures(database: Pool): Promise<void> {
  await database.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, 'rbac-matrix-a', 'RBAC Matrix A', 'active'), ($2, 'rbac-matrix-b', 'RBAC Matrix B', 'active')", [scopeA.tenantId, scopeB.tenantId]);
  await database.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, 'rbac-company-a', 'RBAC Company A', 'active'), ($3, $4, 'rbac-company-b', 'RBAC Company B', 'active')", [scopeA.companyId, scopeA.tenantId, scopeB.companyId, scopeB.tenantId]);

  for (const roleCase of roleCases) {
    await seedIdentity(database, roleCase.userId, scopeA, roleCase.membershipRole, `RBAC ${roleCase.membershipRole}`);
  }
  await seedIdentity(database, scopeB.userId, scopeB, 'manager', 'RBAC Foreign Manager');

  await withFixtureScope(database, scopeA, async (client) => {
    await client.query(`
      INSERT INTO business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, 'A', 'Allowed Unit', 'ACTIVE', $4, now(), now()),
             ($5, $2, $3, 'B', 'Forbidden Unit', 'ACTIVE', $4, now(), now())
    `, [unitA, scopeA.tenantId, scopeA.companyId, roleCases[0]!.userId, unitAForbidden]);
    for (const roleCase of roleCases) {
      await client.query(`
        INSERT INTO business_unit_memberships
          (id, tenant_id, company_id, business_unit_id, user_id, role, status, created_by, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $5, now(), now())
      `, [randomUUID(), scopeA.tenantId, scopeA.companyId, unitA, roleCase.userId, roleCase.membershipRole === 'viewer' ? 'VIEWER' : 'MEMBER']);
    }
    for (const [resource, ids] of Object.entries(records)) {
      await client.query(`
        INSERT INTO workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
        VALUES ($1, $2, $3, $4, jsonb_build_object('title', $5::text, 'businessUnitId', $6::text), $7, $7),
               ($8, $2, $3, $4, jsonb_build_object('title', $9::text, 'businessUnitId', $10::text), $7, $7)
      `, [
        ids.allowed, scopeA.tenantId, scopeA.companyId, resource, `${resource} allowed`, unitA, roleCases[0]!.userId,
        ids.forbiddenUnit, `${resource} forbidden unit`, unitAForbidden,
      ]);
    }
  });

  await withFixtureScope(database, scopeB, async (client) => {
    await client.query(`
      INSERT INTO business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, 'F', 'Foreign Unit', 'ACTIVE', $4, now(), now())
    `, [unitB, scopeB.tenantId, scopeB.companyId, scopeB.userId]);
    await client.query(`
      INSERT INTO business_unit_memberships
        (id, tenant_id, company_id, business_unit_id, user_id, role, status, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'MEMBER', 'ACTIVE', $5, now(), now())
    `, [randomUUID(), scopeB.tenantId, scopeB.companyId, unitB, scopeB.userId]);
    for (const [resource, ids] of Object.entries(records)) {
      await client.query(`
        INSERT INTO workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
        VALUES ($1, $2, $3, $4, jsonb_build_object('title', $5::text, 'businessUnitId', $6::text), $7, $7)
      `, [ids.foreignTenant, scopeB.tenantId, scopeB.companyId, resource, `${resource} foreign tenant`, unitB, scopeB.userId]);
    }
  });
}

async function seedIdentity(
  database: Pool,
  userId: string,
  scope: { tenantId: string; companyId: string },
  membershipRole: MembershipRole,
  name: string,
): Promise<void> {
  await database.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [userId, `${membershipRole}-${userId.slice(-2)}@rbac.dz23.test`, name]);
  await database.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'active')", [randomUUID(), scope.tenantId, userId, membershipRole]);
  await database.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')", [randomUUID(), scope.tenantId, scope.companyId, userId, membershipRole]);
}

async function cleanupFixtures(database: Pool): Promise<void> {
  const tenantIds = [scopeA.tenantId, scopeB.tenantId];
  const userIds = [...roleCases.map((item) => item.userId), scopeB.userId];
  for (const scope of [scopeA, scopeB]) {
    await withFixtureScope(database, scope, async (client) => {
      await client.query('DELETE FROM workspace_records WHERE tenant_id = $1', [scope.tenantId]);
      await client.query('DELETE FROM workspace_activity_events WHERE tenant_id = $1', [scope.tenantId]);
      await client.query('DELETE FROM business_unit_memberships WHERE tenant_id = $1', [scope.tenantId]);
      await client.query('DELETE FROM business_units WHERE tenant_id = $1', [scope.tenantId]);
    });
  }
  await database.query('DELETE FROM company_memberships WHERE tenant_id = ANY($1::text[]) OR user_id = ANY($2::text[])', [tenantIds, userIds]);
  await database.query('DELETE FROM tenant_memberships WHERE tenant_id = ANY($1::text[]) OR user_id = ANY($2::text[])', [tenantIds, userIds]);
  await database.query('DELETE FROM companies WHERE tenant_id = ANY($1::text[])', [tenantIds]);
  await database.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [userIds]);
  await database.query('DELETE FROM tenants WHERE id::text = ANY($1::text[])', [tenantIds]);
}

async function withFixtureScope<T>(
  database: Pool,
  scope: { tenantId: string; companyId: string },
  task: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
    const result = await task(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function token(
  roleCase: RoleCase,
  scope: { tenantId: string; companyId: string },
  businessUnitId: string,
): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: scope.tenantId,
    role: roleCase.actorRole,
    allowedRoles: [roleCase.actorRole],
    allowedCompanyIds: [{ tenantId: scope.tenantId, companyId: scope.companyId }],
    allowedBusinessUnitIds: [businessUnitId],
    ...(roleCase.actorRole === 'platform_owner' ? { isPlatformActor: true } : {}),
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject(roleCase.userId)
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode(jwtSecret));
}
