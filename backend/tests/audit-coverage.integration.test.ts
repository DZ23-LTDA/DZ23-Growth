import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailQueryRepository, DrizzleAuditTrailRepository, auditHook } from '../api/src/audit-trail/index.js';
import { JwtTokenIssuer, hashSessionToken } from '../api/src/auth/index.js';
import { PostgresTotpRepository, TotpService, base32Decode, bindTotpService, hotp } from '../api/src/auth/totp/index.js';
import { CompanySettingsRepository, CompanySettingsService } from '../api/src/companies/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { registerPublicAuthTotpRoutes } from '../api/src/plugins/public-auth-totp.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditTrailCursor, AuditTrailFilters, AuditTrailInsertRow, AuditTrailQueryRepository, AuditTrailRepository, AuditTrailScope } from '../api/src/audit-trail/index.js';
import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';

/*
 * F1-D3 no Postgres real: o evento da trilha entra NA MESMA TRANSAÇÃO da mudança.
 *   - cadastro (workspace_records), configurações da empresa, troca de empresa (sessão) e 2FA
 *     (credencial do usuário): com a trilha no ar, mudança e evento ficam;
 *   - com a gravação do evento recusada PELO BANCO (RLS da audit_trail: evento em nome de outra
 *     empresa), a transação inteira é desfeita: a mudança não fica.
 * A troca de empresa e o 2FA rodam em transações com OUTRO escopo de RLS (sessão, credencial): o
 * escopo da empresa é ligado só para o INSERT do evento e volta em seguida (a troca termina).
 * Os eventos ficam no banco descartável (a trilha não aceita DELETE).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

/** Trilha no Postgres; com `forge`, grava o evento em nome de outra empresa (o RLS recusa). */
class PostgresAuditStore implements AuditTrailRepository, AuditTrailQueryRepository {
  forge = false;
  private readonly writer: DrizzleAuditTrailRepository;
  private readonly reader: DrizzleAuditTrailQueryRepository;

  constructor(database: DatabaseService) {
    this.writer = new DrizzleAuditTrailRepository(database);
    this.reader = new DrizzleAuditTrailQueryRepository(database);
  }

  private forged(row: AuditTrailInsertRow): AuditTrailInsertRow {
    return this.forge ? { ...row, companyId: `empresa-forjada-${randomUUID()}` } : row;
  }

  insert(row: AuditTrailInsertRow) { return this.writer.insert(this.forged(row)); }
  insertInTransaction(transaction: DatabaseTransaction, row: AuditTrailInsertRow) { return this.writer.insertInTransaction(transaction, this.forged(row)); }
  listByRecord(scope: AuditTrailScope, resource: string, recordId: string, limit?: number) { return this.writer.listByRecord(scope, resource, recordId, limit); }
  list(scope: AuditTrailScope, filters: AuditTrailFilters, after: AuditTrailCursor | null, limit: number) { return this.reader.list(scope, filters, after, limit); }
}

const user = randomUUID();
const tenantA = randomUUID();
const tenantB = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();

describeWithDatabase('trilha de auditoria na mesma transação da mudança (F1-D3, Postgres real)', () => {
  let fixtures: Pool;
  let auditDatabase: DatabaseService;
  let store: PostgresAuditStore;
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let clockMs = Date.now();

  beforeAll(async () => {
    fixtures = new Pool({ connectionString: migrationUrl, max: 1 });
    auditDatabase = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000',
    })));
    store = new PostgresAuditStore(auditDatabase);
    context = await buildTestApp({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000',
    }, { auditTrailRepository: store });
    if (!context.app.hasRoute({ method: 'POST', url: '/api/auth/totp/confirm' })) {
      await registerPublicAuthTotpRoutes(context.app, context.config);
    }
    bindTotpService(context.app, new TotpService({
      repository: new PostgresTotpRepository(context.database),
      secret: context.config.get('JWT_SECRET'),
      clock: { now: () => new Date(clockMs) },
    }));

    await fixtures.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [user, `${user}@example.com`, 'Dona D3']);
    for (const [tenantId, companyId] of [[tenantA, companyA], [tenantB, companyB]] as const) {
      await fixtures.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, 'active')", [tenantId, `d3-${tenantId}`, 'Inquilino D3']);
      await fixtures.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [companyId, tenantId, `d3-${companyId}`, 'Empresa D3']);
      await fixtures.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), tenantId, user]);
      await fixtures.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), tenantId, companyId, user]);
    }
  }, 60_000);

  afterAll(async () => {
    await context?.close();
    await auditDatabase?.shutdown();
    await fixtures?.end();
  });

  async function signIn() {
    const session = await context.sessions.createSession({
      userId: user, tenantId: tenantA, companyIds: [companyA], role: 'manager', metadata: {},
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const issued = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueTokenPair({ session, allowedRoles: ['manager'] });
    if (!issued.success) throw new Error('token issue failed in test setup');
    await context.sessions.markRefreshRotated({
      sessionId: session.id,
      refreshTokenHash: hashSessionToken(issued.tokens.refreshToken),
      refreshTokenVersion: session.refreshTokenVersion + 1,
    });
    return { sessionId: session.id, accessToken: issued.tokens.accessToken, refreshToken: issued.tokens.refreshToken };
  }

  function call(token: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>, cookie?: string) {
    return context.app.inject({ method, url, headers: { authorization: `Bearer ${token}`, ...(cookie ? { cookie } : {}) }, ...(payload ? { payload } : {}) });
  }

  async function events(companyId: string, action: string, recordId: string) {
    const { rows } = await fixtures.query<{ actor_id: string; company_id: string; changes: Record<string, unknown> | null }>(
      'SELECT actor_id, company_id, changes FROM public.audit_trail WHERE tenant_id = ANY($1::text[]) AND company_id = $2 AND action = $3 AND record_id = $4',
      [[tenantA, tenantB], companyId, action, recordId],
    );
    return rows;
  }

  // F2-I3: contacts saiu de workspace_records (410); o mesmo cadastro genérico com tarefas, mesmas asserções.
  it('cadastro: record.create grava junto; evento recusado pelo banco desfaz o cadastro', async () => {
    const { accessToken } = await signIn();
    const created = await call(accessToken, 'POST', '/api/tasks', { name: 'Cliente Auditado D3', apiToken: 'segredo-d3' });
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().data.id as string;
    const rows = await events(companyA, 'record.create', id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_id).toBe(user);
    expect(rows[0]!.changes).toMatchObject({ name: [null, 'Cliente Auditado D3'], apiToken: ['[oculto]', '[oculto]'] });

    store.forge = true;
    try {
      const refused = await call(accessToken, 'POST', '/api/tasks', { name: 'Cliente Que Nao Pode Ficar D3' });
      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toMatchObject({ code: 'AUDIT_WRITE_FAILED' });
      const edit = await call(accessToken, 'PATCH', `/api/tasks/${id}`, { name: 'Nome Que Nao Pode Ficar' });
      expect(edit.statusCode).toBe(503);
    } finally {
      store.forge = false;
    }
    const { rows: tasks } = await fixtures.query<{ name: string }>(
      "SELECT data->>'name' AS name FROM workspace_records WHERE tenant_id = $1 AND company_id = $2 AND resource = 'tasks' AND deleted_at IS NULL ORDER BY name",
      [tenantA, companyA],
    );
    expect(tasks.map((row) => row.name)).toEqual(['Cliente Auditado D3']);
  }, 60_000);

  it('configurações (repositório Drizzle): company.settings.update grava junto; evento recusado desfaz a gravação', async () => {
    // O app de teste usa configurações em memória; aqui o serviço com o repositório do Postgres.
    const service = new CompanySettingsService(new CompanySettingsRepository(context.database), context.companies);
    const audit = new AuditTrailService({ repository: store, nodeEnv: 'test' });
    const request = {
      id: `req-${randomUUID()}`, ip: '198.51.100.30', authenticated: true,
      actor: { id: user, role: 'manager', tenantId: tenantA, companyId: companyA, companyIds: [companyA] },
      membershipContext: { actorId: user, tenantId: tenantA, companyId: companyA, tenantRole: 'manager', companyRole: 'manager', status: 'active', allowedCompanyIds: [companyA], roles: ['manager'] },
    } as unknown as FastifyRequest;
    const tenantContext = createTenantContext({
      identity: { tenantId: tenantA, companyId: companyA, actorId: user },
      scope: 'company', source: 'system_operation', systemOperation: true,
      policy: { allowSystemOperation: true, allowedCompanyIds: [companyA] },
    });
    const input = { tenantId: tenantA, companyId: companyA, actorId: user };

    await service.update(tenantContext, { ...input, patch: { tradeName: 'Loja Auditada D3' } }, auditHook(request, audit));
    expect(await events(companyA, 'company.settings.update', companyA)).toHaveLength(1);

    store.forge = true;
    try {
      await expect(service.update(tenantContext, { ...input, patch: { tradeName: 'Nome Que Nao Pode Ficar', businessBranch: 'comercio' } }, auditHook(request, audit)))
        .rejects.toMatchObject({ code: 'AUDIT_WRITE_FAILED' });
    } finally {
      store.forge = false;
    }
    const { rows } = await fixtures.query<{ trade_name: string; business_branch: string | null }>(
      'SELECT trade_name, business_branch FROM company_settings WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL',
      [tenantA, companyA],
    );
    expect(rows).toEqual([{ trade_name: 'Loja Auditada D3', business_branch: null }]);
    const { rows: company } = await fixtures.query<{ type: string | null }>('SELECT type FROM companies WHERE id = $1', [companyA]);
    expect(company[0]!.type).not.toBe('commerce');
  }, 60_000);

  it('troca de empresa: evento na empresa de destino, na transação da sessão; recusado → nada muda', async () => {
    const refusedSession = await signIn();
    store.forge = true;
    try {
      const refused = await call(refusedSession.accessToken, 'POST', '/api/auth/session/company', { companyId: companyB }, `dz23_rt=${refusedSession.refreshToken}`);
      expect(refused.statusCode, refused.body).toBe(503);
    } finally {
      store.forge = false;
    }
    const { rows: still } = await fixtures.query<{ status: string }>('SELECT status FROM auth_sessions WHERE id = $1::uuid', [refusedSession.sessionId]);
    expect(still).toEqual([{ status: 'active' }]);
    expect((await call(refusedSession.accessToken, 'GET', '/api/auth/me')).statusCode).toBe(200);

    const switched = await call(refusedSession.accessToken, 'POST', '/api/auth/session/company', { companyId: companyB }, `dz23_rt=${refusedSession.refreshToken}`);
    expect(switched.statusCode, switched.body).toBe(200);
    const newSession = switched.json().data.sessionId as string;
    const rows = await events(companyB, 'session.company.switch', newSession);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_id).toBe(user);
    expect(rows[0]!.changes).toMatchObject({ companyId: [companyA, companyB] });
    // O escopo de empresa ligado só para o INSERT não vazou: a sessão nova é a única ativa e funciona.
    const { rows: active } = await fixtures.query<{ id: string }>("SELECT id::text FROM auth_sessions WHERE user_id = $1::uuid AND status = 'active'", [user]);
    expect(active.map((row) => row.id)).toContain(newSession);
    expect((await call(switched.json().data.accessToken as string, 'GET', '/api/auth/me')).statusCode).toBe(200);
  }, 60_000);

  it('2FA: auth.totp.enable grava na transação da credencial; recusado → o 2FA não liga', async () => {
    const { accessToken } = await signIn();
    const setup = await call(accessToken, 'POST', '/api/auth/totp/setup', {});
    expect(setup.statusCode, setup.body).toBe(200);
    const secret = base32Decode(new URL(setup.json().data.otpauthUrl as string).searchParams.get('secret') ?? '');
    const code = () => hotp(secret, Math.floor(clockMs / 30_000));

    store.forge = true;
    try {
      const refused = await call(accessToken, 'POST', '/api/auth/totp/confirm', { code: code() });
      expect(refused.statusCode, refused.body).toBe(503);
    } finally {
      store.forge = false;
    }
    const { rows: pending } = await fixtures.query<{ confirmed_at: Date | null }>('SELECT confirmed_at FROM public.user_totp WHERE user_id = $1::uuid', [user]);
    expect(pending).toEqual([{ confirmed_at: null }]);

    clockMs += 60_000;
    const enabled = await call(accessToken, 'POST', '/api/auth/totp/confirm', { code: code() });
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(await events(companyA, 'auth.totp.enable', user)).toHaveLength(1);
    const { rows: confirmed } = await fixtures.query<{ confirmed: boolean }>('SELECT confirmed_at IS NOT NULL AS confirmed FROM public.user_totp WHERE user_id = $1::uuid', [user]);
    expect(confirmed).toEqual([{ confirmed: true }]);
  }, 60_000);
});
