import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';

import { JwtTokenIssuer, hashSessionToken } from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F1-E1 contra o Postgres real (RLS, list_login_tenants, sessões e auditoria de sessão gravadas
 * no banco). Empresas A e B em inquilinos diferentes, no molde das empresas de teste A e B do seed
 * da F0 (C3), com ids novos a cada execução: o usuário tem vínculo ativo nas duas. C é de outro
 * dono; D tem vínculo ativo na empresa mas o vínculo com o INQUILINO está suspenso; S é empresa
 * suspensa com vínculo ativo.
 */

const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase([
  'TENANT_DATABASE_INTEGRATION_URL',
  'TENANT_MIGRATION_DATABASE_INTEGRATION_URL',
]);

const user = randomUUID();
const otherOwner = randomUUID();
const tenantA = randomUUID();
const tenantB = randomUUID();
const tenantC = randomUUID();
const tenantD = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const companyC = randomUUID();
const companyD = randomUUID();
const companyS = randomUUID();
const tenantIds = [tenantA, tenantB, tenantC, tenantD];
const userIds = [user, otherOwner];

describeWithDatabase('troca de empresa no servidor contra o PostgreSQL (F1-E1)', () => {
  it('troca A -> B: token antigo 401, contatos só da B, recusas 403 e auditoria nas duas empresas', async () => {
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    });
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });

    try {
      await cleanup(fixtures);
      await seed(fixtures);
      // F2-I3: contacts saiu de workspace_records (410); o mesmo registro genérico com tarefas.
      await context.app.workspaceRecords.create({
        tenantId: tenantA, companyId: companyA, resource: 'tasks', actorId: user,
        data: { name: 'Cliente Exclusivo da A', email: 'cliente-a@example.com' },
      });
      await context.app.workspaceRecords.create({
        tenantId: tenantB, companyId: companyB, resource: 'tasks', actorId: user,
        data: { name: 'Cliente Exclusivo da B', email: 'cliente-b@example.com' },
      });

      const signedIn = await signIn(context);
      const contactsBefore = await listContacts(context, signedIn.accessToken);
      expect(contactsBefore.statusCode, contactsBefore.body).toBe(200);
      expect(names(contactsBefore.json())).toEqual(['Cliente Exclusivo da A']);

      const meBefore = await me(context, signedIn.accessToken);
      expect(meBefore.statusCode, meBefore.body).toBe(200);
      const listed = meBefore.json().data.companies as Array<{ id: string; tenantId: string; status: string }>;
      expect(listed.map((item) => item.id).sort()).toEqual([companyA, companyB, companyS].sort());
      expect(listed).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: companyA, tenantId: tenantA, name: 'Empresa A Teste E1', status: 'active' }),
        expect.objectContaining({ id: companyB, tenantId: tenantB, name: 'Empresa B Teste E1', status: 'active' }),
        expect.objectContaining({ id: companyS, tenantId: tenantA, status: 'suspended' }),
      ]));

      for (const [companyId, code] of [
        [companyC, 'COMPANY_NOT_ALLOWED'],
        [companyD, 'COMPANY_NOT_ALLOWED'],
        [companyS, 'COMPANY_SUSPENDED'],
      ] as const) {
        const refused = await switchCompany(context, signedIn, companyId);
        expect(refused.statusCode, `${companyId}: ${refused.body}`).toBe(403);
        expect(refused.json()).toMatchObject({ code });
      }
      expect((await me(context, signedIn.accessToken)).statusCode).toBe(200);

      const switched = await switchCompany(context, signedIn, companyB);
      expect(switched.statusCode, switched.body).toBe(200);
      const body = switched.json().data;
      expect(body).toMatchObject({ activeCompanyId: companyB, tenant: { tenantId: tenantB } });

      const oldToken = await listContacts(context, signedIn.accessToken);
      expect(oldToken.statusCode).toBe(401);

      const contactsAfter = await listContacts(context, body.accessToken);
      expect(contactsAfter.statusCode, contactsAfter.body).toBe(200);
      expect(names(contactsAfter.json())).toEqual(['Cliente Exclusivo da B']);
      expect(contactsAfter.body).not.toContain('Cliente Exclusivo da A');

      const forged = await context.app.inject({
        method: 'GET',
        url: `/api/tasks?companyId=${companyA}`,
        headers: { authorization: `Bearer ${body.accessToken}` },
      });
      expect(forged.statusCode).toBe(403);
      expect(forged.body).not.toContain('Cliente Exclusivo da A');

      const audit = await fixtures.query<{ action: string; tenant_id: string; company_id: string; session_id: string }>(
        `SELECT action, tenant_id, company_id, session_id::text
           FROM auth_session_audit_events
          WHERE user_id = $1::uuid AND reason_code = 'SESSION_COMPANY_SWITCH'
          ORDER BY action`,
        [user],
      );
      expect(audit.rows).toEqual([
        { action: 'session_created', tenant_id: tenantB, company_id: companyB, session_id: body.sessionId },
        { action: 'session_revoked', tenant_id: tenantA, company_id: companyA, session_id: signedIn.sessionId },
      ]);
    } finally {
      await cleanup(fixtures).catch(() => undefined);
      await fixtures.end();
      await context.close();
    }
  }, 60_000);

  it('FIX1: duas trocas simultâneas com a mesma sessão terminam com só UMA sessão nova válida', async () => {
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    });
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });

    // Ids próprios: a trilha de sessão é append-only (nem o migrador apaga), então o cleanup do
    // primeiro teste para no meio e os dados dele ficam; aqui nada colide com eles.
    const raceUser = randomUUID();
    const raceTenantA = randomUUID();
    const raceTenantB = randomUUID();
    const raceCompanyA = randomUUID();
    const raceCompanyB = randomUUID();

    try {
      await fixtures.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [raceUser, `${raceUser}@example.com`, 'Dono Corrida FIX1']);
      for (const [tenantId, companyId] of [[raceTenantA, raceCompanyA], [raceTenantB, raceCompanyB]] as const) {
        await fixtures.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, 'active')", [tenantId, `fix1-${tenantId}`, 'Inquilino Corrida FIX1']);
        await fixtures.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [companyId, tenantId, `fix1-${companyId}`, 'Empresa Corrida FIX1']);
        await fixtures.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), tenantId, raceUser]);
        await fixtures.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), tenantId, companyId, raceUser]);
      }
      const signedIn = await signIn(context, { userId: raceUser, tenantId: raceTenantA, companyId: raceCompanyA });

      const responses = await Promise.all([
        switchCompany(context, signedIn, raceCompanyB),
        switchCompany(context, signedIn, raceCompanyB),
      ]);

      expect(responses.map((response) => response.statusCode).sort(), responses.map((r) => String(r.json().code ?? r.statusCode)).join(' | '))
        .toEqual([200, 401]);
      const winner = responses.find((response) => response.statusCode === 200)!.json().data;
      const active = await fixtures.query<{ id: string }>(
        "SELECT id::text FROM auth_sessions WHERE user_id = $1::uuid AND status = 'active' ORDER BY id",
        [raceUser],
      );
      expect(active.rows).toEqual([{ id: winner.sessionId }]);
      const old = await fixtures.query<{ status: string }>('SELECT status FROM auth_sessions WHERE id = $1::uuid', [signedIn.sessionId]);
      expect(old.rows).toEqual([{ status: 'revoked' }]);
    } finally {
      await fixtures.query('DELETE FROM auth_sessions WHERE user_id = $1::uuid', [raceUser]).catch(() => undefined);
      await fixtures.end();
      await context.close();
    }
  }, 60_000);

  // F1-FIX3 item 5: revogar a antiga e criar a nova numa transação só. Se a criação (inclusive a
  // emissão do par, que acontece dentro da transação) falhar, NADA muda: a sessão antiga continua
  // ativa com o mesmo refresh e nenhuma sessão nova fica no banco.
  it('FIX3: se a criação da sessão nova falhar, a antiga continua válida e nada novo fica no banco', async () => {
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    });
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });
    const failUser = randomUUID();
    const failTenantA = randomUUID();
    const failTenantB = randomUUID();
    const failCompanyA = randomUUID();
    const failCompanyB = randomUUID();

    try {
      await fixtures.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [failUser, `${failUser}@example.com`, 'Dono Falha FIX3']);
      for (const [tenantId, companyId] of [[failTenantA, failCompanyA], [failTenantB, failCompanyB]] as const) {
        await fixtures.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, 'active')", [tenantId, `fix3-${tenantId}`, 'Inquilino Falha FIX3']);
        await fixtures.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [companyId, tenantId, `fix3-${companyId}`, 'Empresa Falha FIX3']);
        await fixtures.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), tenantId, failUser]);
        await fixtures.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), tenantId, companyId, failUser]);
      }
      const signedIn = await signIn(context, { userId: failUser, tenantId: failTenantA, companyId: failCompanyA });

      const issue = vi.spyOn(JwtTokenIssuer.prototype, 'issueTokenPair')
        .mockResolvedValueOnce({ success: false, code: 'TOKEN_ISSUE_FAILED', message: 'falha simulada' } as never);
      const failed = await switchCompany(context, signedIn, failCompanyB);
      issue.mockRestore();
      expect(failed.statusCode, failed.body).toBe(503);
      expect(failed.json()).toMatchObject({ code: 'LOGIN_TOKEN_ISSUE_FAILED' });

      const rows = await fixtures.query<{ id: string; status: string }>(
        'SELECT id::text, status FROM auth_sessions WHERE user_id = $1::uuid ORDER BY created_at',
        [failUser],
      );
      expect(rows.rows).toEqual([{ id: signedIn.sessionId, status: 'active' }]);
      // A sessão antiga segue de pé: o token de acesso vale e o mesmo refresh troca de empresa depois.
      expect((await listContacts(context, signedIn.accessToken)).statusCode).toBe(200);
      const retried = await switchCompany(context, signedIn, failCompanyB);
      expect(retried.statusCode, retried.body).toBe(200);
      expect(retried.json().data).toMatchObject({ activeCompanyId: failCompanyB });
    } finally {
      vi.restoreAllMocks();
      await fixtures.query('DELETE FROM auth_sessions WHERE user_id = $1::uuid', [failUser]).catch(() => undefined);
      await fixtures.end();
      await context.close();
    }
  }, 60_000);
});

type Context = Awaited<ReturnType<typeof buildTestApp>>;

async function signIn(context: Context, who = { userId: user, tenantId: tenantA, companyId: companyA }) {
  const session = await context.sessions.createSession({
    userId: who.userId,
    tenantId: who.tenantId,
    companyIds: [who.companyId],
    role: 'manager',
    metadata: {},
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const issued = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueTokenPair({
    session,
    allowedRoles: ['manager'],
  });
  if (!issued.success) throw new Error('token issue failed in test setup');
  await context.sessions.markRefreshRotated({
    sessionId: session.id,
    refreshTokenHash: hashSessionToken(issued.tokens.refreshToken),
    refreshTokenVersion: session.refreshTokenVersion + 1,
  });
  return { sessionId: session.id, accessToken: issued.tokens.accessToken, refreshToken: issued.tokens.refreshToken };
}

async function switchCompany(context: Context, signedIn: { accessToken: string; refreshToken: string }, companyId: string) {
  return context.app.inject({
    method: 'POST',
    url: '/api/auth/session/company',
    headers: { authorization: `Bearer ${signedIn.accessToken}`, cookie: `dz23_rt=${signedIn.refreshToken}` },
    payload: { companyId },
  });
}

async function me(context: Context, accessToken: string) {
  return context.app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${accessToken}` } });
}

async function listContacts(context: Context, accessToken: string) {
  return context.app.inject({ method: 'GET', url: '/api/tasks', headers: { authorization: `Bearer ${accessToken}` } });
}

function names(body: { data: { items: Array<{ name?: string; data?: { name?: string } }> } }): string[] {
  return body.data.items.map((item) => item.name ?? item.data?.name ?? '').sort();
}

async function seed(database: Pool): Promise<void> {
  const tenant = (id: string, name: string) => database.query(
    'INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, \'active\')',
    [id, `e1-${id}`, name],
  );
  const company = (id: string, tenantId: string, name: string, status = 'active') => database.query(
    'INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, $5)',
    [id, tenantId, `e1-${id}`, name, status],
  );
  const tenantMembership = (tenantId: string, userId: string, status = 'active') => database.query(
    'INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, \'manager\', $4)',
    [randomUUID(), tenantId, userId, status],
  );
  const companyMembership = (tenantId: string, companyId: string, userId: string) => database.query(
    'INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, \'manager\', \'active\')',
    [randomUUID(), tenantId, companyId, userId],
  );

  await database.query('INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, \'active\')', [user, `${user}@example.com`, 'Dono A e B E1']);
  await database.query('INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, \'active\')', [otherOwner, `${otherOwner}@example.com`, 'Dono C E1']);
  await tenant(tenantA, 'Inquilino A E1');
  await tenant(tenantB, 'Inquilino B E1');
  await tenant(tenantC, 'Inquilino C E1');
  await tenant(tenantD, 'Inquilino D E1');
  await company(companyA, tenantA, 'Empresa A Teste E1');
  await company(companyS, tenantA, 'Empresa Suspensa E1', 'suspended');
  await company(companyB, tenantB, 'Empresa B Teste E1');
  await company(companyC, tenantC, 'Empresa C Sem Vinculo E1');
  await company(companyD, tenantD, 'Empresa D Inquilino Suspenso E1');
  await tenantMembership(tenantA, user);
  await tenantMembership(tenantB, user);
  await tenantMembership(tenantD, user, 'suspended');
  await tenantMembership(tenantC, otherOwner);
  await companyMembership(tenantA, companyA, user);
  await companyMembership(tenantA, companyS, user);
  await companyMembership(tenantB, companyB, user);
  await companyMembership(tenantD, companyD, user);
  await companyMembership(tenantC, companyC, otherOwner);
}

async function cleanup(database: Pool): Promise<void> {
  await database.query('DELETE FROM workspace_records WHERE tenant_id = ANY($1::text[])', [tenantIds]);
  await database.query('DELETE FROM auth_session_audit_events WHERE user_id::text = ANY($1::text[])', [userIds]);
  await database.query('DELETE FROM auth_sessions WHERE user_id::text = ANY($1::text[])', [userIds]);
  await database.query('DELETE FROM company_memberships WHERE tenant_id = ANY($1::text[]) OR user_id = ANY($2::text[])', [tenantIds, userIds]);
  await database.query('DELETE FROM tenant_memberships WHERE tenant_id = ANY($1::text[]) OR user_id = ANY($2::text[])', [tenantIds, userIds]);
  await database.query('DELETE FROM companies WHERE tenant_id = ANY($1::text[])', [tenantIds]);
  await database.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [userIds]);
  await database.query('DELETE FROM tenants WHERE id::text = ANY($1::text[])', [tenantIds]);
}
