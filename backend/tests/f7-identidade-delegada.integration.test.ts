import { createHash, randomUUID } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { requireAccess } from '../api/src/access-control/require-access.js';
import { successResponse } from '../api/src/core/responses.js';
import { purgeExpiredOAuth } from '../api/src/oauth-server/oauth-cleanup.job.js';
import { s256Challenge } from '../api/src/oauth-server/pkce.js';
import { PUBLIC_API_V1_DELEGATED_ROUTES } from '../api/src/public-api/v1/catalog.js';
import { WorkspaceModuleAccessService } from '../api/src/workspace-records/workspace-module-access.service.js';
import { buildTestApp } from './helpers/app.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DelegatedRoute } from '../api/src/plugins/delegated-auth.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-B3: autorização e identidade delegada no app MONTADO (buildApp) contra o Postgres, com o papel dz23_app e RLS. Pessoa, vínculo,
 * perfil, módulo e assinatura são lidos do banco; o teste muda a linha e a chamada seguinte já sente. Precisa das junções da B3
 * (app.ts, helpers/app.ts, access.service.ts, redirect-uri.ts e inventário). Dados SINTETICOS; banco descartável; sem rede.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const ISSUER = 'http://localhost:3333';
const API = `${ISSUER}/api/v1`;
const CIMD = 'https://app.sintetico.exemplo/oauth/cliente.json';
const REDIRECT = 'https://app.sintetico.exemplo/retorno';
const STATE = 'estado-SINTETICO-unico-b3';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const PROBES: DelegatedRoute[] = [
  { method: 'GET', url: '/api/v1/prova-titulos', resource: 'api', scope: 'receivables:read', action: 'view' },
  { method: 'POST', url: '/api/v1/prova-clientes', resource: 'api', scope: 'contacts:write', action: 'create' },
  { method: 'GET', url: '/api/v1/prova-estoque', resource: 'api', scope: 'inventory:read', action: 'view' },
];
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
type Row = Record<string, unknown>;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

describeWithDatabase('F7-B3: identidade delegada no app montado', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app1 = new Client({ connectionString: appUrl });
  const ana = randomUUID();
  const beto = randomUUID();
  const sessions = new Map<string, string>();
  const output: string[] = [];
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let A: EstoqueScope;
  let B: EstoqueScope;

  const rows = async (scope: EstoqueScope, text: string, ...values: unknown[]): Promise<Row[]> => {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      const result = await admin.query<Row>(text, values);
      await admin.query('COMMIT');
      return result.rows;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  };
  const jwt = (who: string, scope = A) => new SignJWT({ tenantId: scope.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [scope], sessionId: sessions.get(`${who}:${scope.companyId}`) })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(who).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  const params = (over: Record<string, string> = {}) => ({
    response_type: 'code', client_id: CIMD, redirect_uri: REDIRECT, scope: 'receivables:read contacts:write inventory:read', state: STATE, resource: API, code_challenge: s256Challenge(VERIFIER), code_challenge_method: 'S256', ...over,
  });
  const consent = async (who: string, over: Record<string, string> = {}, scope = A) => {
    const query = params(over);
    const authorization = `Bearer ${await jwt(who, scope)}`;
    const view = await context.app.inject({ method: 'GET', url: '/api/oauth/consent', query, headers: { authorization } });
    expect(view.statusCode, view.body).toBe(200);
    const { requestHash, formToken } = view.json().data;
    const answer = await context.app.inject({
      method: 'POST', url: '/api/oauth/consent', headers: { authorization, origin: 'http://localhost:5173' },
      payload: { params: query, requestHash, formToken, companyId: scope.companyId, decision: 'permitir', scopes: query.scope.split(' ') },
    });
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json().data.redirectTo as string;
  };
  const form = (url: string, body: Record<string, string>, headers: Record<string, string> = {}) => context.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, payload: new URLSearchParams(body).toString() });
  const exchange = async (redirectTo: string) => (await form('/oauth/token', { grant_type: 'authorization_code', client_id: CIMD, code: new URL(redirectTo).searchParams.get('code')!, code_verifier: VERIFIER, resource: API })).json() as { access_token: string; refresh_token: string };
  const tokens = async (who: string, over: Record<string, string> = {}, scope = A) => exchange(await consent(who, over, scope));
  const call = async (token: string, url = '/api/v1/prova-titulos', over: { method?: 'POST'; payload?: object; headers?: Record<string, string> } = {}) => {
    const answer = await context.app.inject({ method: over.method ?? 'GET', url, headers: { authorization: `Bearer ${token}`, ...over.headers }, ...(over.payload ? { payload: over.payload } : {}) });
    return { status: answer.statusCode, code: answer.json().code as string | undefined, data: answer.json().data as Row | null };
  };

  beforeAll(async () => {
    // O log do servidor sai pelo descritor 1: guarda a saída de verdade do processo.
    for (const name of ['writeSync', 'write'] as const) {
      const original = fs[name] as (...args: unknown[]) => unknown;
      vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
        if (args[0] === 1) output.push(Buffer.isBuffer(args[1]) ? args[1].toString('utf8') : String(args[1]));
        return original.apply(fs, args);
      }) as never);
    }
    await admin.connect();
    await app1.connect();
    [A, B] = (await createTenantWithCompanies(admin, 'f7-b3', 2)).scopes as [EstoqueScope, EstoqueScope];
    for (const [userId, name] of [[ana, 'Ana'], [beto, 'Beto']] as const) await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [userId, `f7b3-${userId}@exemplo.test`, `${name} SINTETICA`]);
    for (const userId of [ana, beto]) await rows(A, "INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, 'operator', 'active')", A.tenantId, userId);
    for (const [scope, userId, role] of [[A, ana, 'company_owner'], [B, ana, 'company_owner'], [A, beto, 'financial']] as const) {
      await rows(scope, "INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'active')", scope.tenantId, scope.companyId, userId, role);
    }
    // O banco novo nasce sem o catálogo de planos (quem grava é o comando de publicação).
    await admin.query("INSERT INTO public.plans (id, code, name, status) SELECT gen_random_uuid(), 'business', 'Avançado', 'active' WHERE NOT EXISTS (SELECT 1 FROM public.plans WHERE code = 'business')");
    for (const feature of ['api.public', 'modules.business', 'workspace.core']) {
      await admin.query("INSERT INTO public.plan_features (id, plan_id, feature_key, enabled) SELECT gen_random_uuid(), p.id, $1::text, true FROM public.plans p WHERE p.code = 'business' AND NOT EXISTS (SELECT 1 FROM public.plan_features f WHERE f.plan_id = p.id AND f.feature_key = $1::text)", [feature]);
    }
    for (const scope of [A, B]) {
      const customer = randomUUID();
      await rows(scope, "INSERT INTO public.billing_customers (id, tenant_id, company_id, status) VALUES ($1, $2, $3, 'active')", customer, scope.tenantId, scope.companyId);
      await rows(scope, `INSERT INTO public.subscriptions (id, tenant_id, company_id, billing_customer_id, plan_id, status, interval, current_period_start, current_period_end)
        VALUES (gen_random_uuid(), $1, $2, $3, (SELECT id FROM public.plans WHERE code = 'business'), 'active', 'monthly', now() - interval '1 day', now() + interval '20 days')`, scope.tenantId, scope.companyId, customer);
    }
    context = await buildTestApp({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000', RATE_LIMIT_MAX: '100000', LOG_LEVEL: 'trace',
    }, {
      oauthServer: { delegatedRoutes: PROBES, clientMetadata: { resolve: async (clientId) => ({ clientId, name: 'Assistente SINTETICO', redirectUris: [REDIRECT, 'http://localhost:3000/retorno'], refreshAllowed: true }) } },
    });
    const { app } = context;
    // O app de teste nasce com os módulos em memória; aqui valem os do banco e a assinatura real.
    Object.assign(app, { workspaceModuleAccess: new WorkspaceModuleAccessService(app.workspaceRecords, app.billing.features) });
    app.get('/api/v1/prova-titulos', { config: { authentication: 'custom', delegated: { resource: 'api', scope: 'receivables:read', action: 'view' } } }, async (request) => {
      const access = await requireAccess(request, { resource: 'finance_receivables', action: 'view' });
      return successResponse({ kind: request.authKind, companyId: request.membershipContext?.companyId, companies: request.membershipContext?.allowedCompanyIds, isOwner: access.isOwner, resources: access.grants.map((grant) => grant.resource) }, request.id);
    });
    app.post('/api/v1/prova-clientes', { config: { authentication: 'custom', delegated: { resource: 'api', scope: 'contacts:write', action: 'create' } } }, async (request) => successResponse({ ok: true }, request.id));
    app.get('/api/v1/prova-estoque', { config: { authentication: 'custom', delegated: { resource: 'api', scope: 'inventory:read', action: 'view' } } }, async (request) => successResponse({ ok: true }, request.id));
    await app.ready();
    for (const [userId, scope] of [[ana, A], [ana, B], [beto, A]] as const) {
      const session = await context.sessions.createSession({ userId, tenantId: scope.tenantId, companyIds: [scope.companyId], allowedBusinessUnitIds: [], role: 'tenant_owner', metadata: {}, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
      sessions.set(`${userId}:${scope.companyId}`, session.id);
    }
  });

  // A trilha do OAuth é só-inserção; o banco da integração é descartável.
  afterAll(async () => {
    await context?.close().catch(() => undefined);
    vi.restoreAllMocks();
    await app1.end();
    await admin.end();
  });

  it('jornada inteira; o dono não leva o acesso de dono, e só a empresa autorizada aparece', async () => {
    expect(await call((await tokens(ana)).access_token)).toEqual({
      status: 200, code: undefined, data: { kind: 'delegado', companyId: A.companyId, companies: [A.companyId], isOwner: false, resources: ['finance_receivables', 'customers', 'inventory'] },
    });
  });

  it('rebaixar o perfil vale na chamada seguinte, e devolver também', async () => {
    const { access_token: token } = await tokens(beto, { scope: 'receivables:read' });
    const setRole = (role: string) => rows(A, 'UPDATE public.company_memberships SET role = $1 WHERE user_id = $2 AND company_id = $3', role, beto, A.companyId);
    expect((await call(token)).status).toBe(200);
    // Perfil próprio sem nada, como quem administra faria na tela.
    const profileId = randomUUID();
    await rows(A, "INSERT INTO public.access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Sem nada SINTETICO')", profileId, A.tenantId, A.companyId);
    await rows(A, 'UPDATE public.company_memberships SET access_profile_id = $1 WHERE user_id = $2 AND company_id = $3', profileId, beto, A.companyId);
    expect(await call(token)).toMatchObject({ status: 403, code: 'ACCESS_ACTION_DENIED' });
    await rows(A, 'UPDATE public.company_memberships SET access_profile_id = NULL WHERE user_id = $1 AND company_id = $2', beto, A.companyId);
    expect((await call(token)).status).toBe(200);
    await setRole('financial');
  });

  it('assinatura cancelada e módulo desligado valem na chamada seguinte', async () => {
    const { access_token: token } = await tokens(ana);
    expect((await call(token, '/api/v1/prova-estoque')).status).toBe(200);
    const moduleId = randomUUID();
    await rows(A, "INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data) VALUES ($1, $2, $3, 'modules', $4)", moduleId, A.tenantId, A.companyId,
      JSON.stringify({ recordType: 'module_state', moduleId: 'inventory', enabled: false, status: 'disabled' }));
    expect(await call(token, '/api/v1/prova-estoque')).toMatchObject({ status: 409, code: 'WORKSPACE_MODULE_NOT_INSTALLED' });
    expect((await call(token)).status).toBe(200);
    await rows(A, 'UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', moduleId);
    await rows(A, "UPDATE public.subscriptions SET status = 'canceled' WHERE company_id = $1", A.companyId);
    try {
      expect(await call(token)).toMatchObject({ status: 403, code: 'BILLING_LICENSE_CANCELED' });
    } finally {
      await rows(A, "UPDATE public.subscriptions SET status = 'active' WHERE company_id = $1", A.companyId);
    }
    expect((await call(token)).status).toBe(200);
  });

  it('pessoa bloqueada → 401; tirada da empresa → 401 e, mesmo se voltar, precisa autorizar de novo', async () => {
    const { access_token: token, refresh_token: refresh } = await tokens(beto, { scope: 'receivables:read' });
    const status = (value: string) => rows(A, 'UPDATE public.company_memberships SET status = $1 WHERE user_id = $2 AND company_id = $3', value, beto, A.companyId);
    await admin.query("UPDATE public.users SET status = 'blocked' WHERE id = $1", [beto]);
    expect((await call(token)).status).toBe(401);
    await admin.query("UPDATE public.users SET status = 'active' WHERE id = $1", [beto]);
    expect((await call(token)).status).toBe(200);
    await status('revoked');
    expect(await call(token)).toMatchObject({ status: 401, code: 'OAUTH_TOKEN_INVALID' });
    await status('active');
    expect((await call(token)).status).toBe(401);
    expect((await form('/oauth/token', { grant_type: 'refresh_token', client_id: CIMD, refresh_token: refresh })).json().error).toBe('invalid_grant');
  });

  it.each([['companies', 'empresa_suspensa'], ['tenants', 'conta_suspensa']] as const)('R-F7-60: suspensa em %s: o token só para enquanto durar, com um registro na trilha, e volta sem nova autorização', async (table, reason) => {
    const { access_token: token, refresh_token: refresh } = await tokens(ana, {}, B);
    const setStatus = (value: string) => rows(B, `UPDATE public.${table} SET status = $1 WHERE id = $2`, value, table === 'tenants' ? B.tenantId : B.companyId);
    const renew = async () => (await form('/oauth/token', { grant_type: 'refresh_token', client_id: CIMD, refresh_token: refresh })).json();
    const trail = () => rows(B, 'SELECT outcome, reason_code FROM public.oauth_audit_events WHERE company_id = $1 AND grant_id = (SELECT family_id FROM public.oauth_tokens WHERE token_hash = $2) ORDER BY created_at DESC, id', B.companyId, createHash('sha256').update(token).digest('hex'));
    expect((await call(token)).status).toBe(200);
    const before = (await trail()).length;
    await setStatus('suspended');
    try {
      const calls = await Promise.all(Array.from({ length: 8 }, () => call(token)));
      for (const answer of calls) expect(answer).toMatchObject({ status: 401, code: 'OAUTH_TOKEN_INVALID' });
      expect((await renew()).error).toBe('temporarily_unavailable');
      expect(await trail()).toHaveLength(before + 1);
      expect((await trail())[0]).toEqual({ outcome: 'recusado', reason_code: reason });
    } finally {
      await setStatus('active');
    }
    expect((await call(token)).status).toBe(200);
    expect((await call((await renew()).access_token)).status).toBe(200);
  });

  it('token da empresa A não alcança a B, embora a pessoa seja dona das duas', async () => {
    const { access_token: token } = await tokens(ana);
    const other = await tokens(ana, {}, B);
    expect((await call(other.access_token)).data).toMatchObject({ companyId: B.companyId, companies: [B.companyId] });
    for (const attempt of [
      call(token, `/api/v1/prova-titulos?companyId=${B.companyId}`), call(token, undefined, { headers: { 'x-company-id': B.companyId } }),
      call(token, '/api/v1/prova-clientes', { method: 'POST', payload: { companyId: B.companyId } }), call(token, '/api/v1/prova-clientes', { method: 'POST', payload: { itens: [{ company_id: B.companyId }] } }),
      call(token, `/api/v1/prova-titulos?companyId=${randomUUID()}`),
    ]) expect(await attempt).toEqual({ status: 404, code: 'OAUTH_RECORD_NOT_FOUND', data: null });
  });

  it('a lista de rotas que aceitam token é fechada: TODA outra rota do app montado recusa com 401', async () => {
    const { access_token: token } = await tokens(ana);
    const accepted: string[] = [];
    const listed = new Set([...PUBLIC_API_V1_DELEGATED_ROUTES, ...PROBES].map((route) => `${route.method} ${route.url}`));
    const inventory = context.app.routePolicyInventory.filter((route) => !['OPTIONS', 'HEAD'].includes(route.method));
    for (const route of inventory) {
      const url = route.path.replace(/:(\w+)(?:\([^)]*\))?/gu, () => randomUUID()).replace(/\*/gu, 'x');
      const { statusCode } = await context.app.inject({ method: route.method as 'GET', url, headers: { authorization: `Bearer ${token}` } });
      if (statusCode !== 401) accepted.push(`${route.method} ${route.path}`);
    }
    expect(inventory.length).toBeGreaterThan(800);
    expect(accepted.filter((route) => !listed.has(route))).toEqual([]);
    expect((await call(token)).status).toBe(200);
  });

  it('R-F7-23: localhost com porta livre só para quem declarou localhost; caminho e esquema continuam exatos', async () => {
    const authorization = `Bearer ${await jwt(ana)}`;
    const view = async (redirect: string) => context.app.inject({ method: 'GET', url: '/api/oauth/consent', query: params({ redirect_uri: redirect }), headers: { authorization } });
    const free = await view('http://localhost:51999/retorno');
    expect(free.json().data).toMatchObject({ redirectLocal: true, redirectHost: 'localhost:51999' });
    expect(free.json().data.warnings.join(' ')).toContain('neste computador');
    for (const bad of ['http://localhost:51999/outro', 'http://127.0.0.1:51999/retorno', 'https://localhost:51999/retorno', 'http://localhost.ataque.exemplo:3000/retorno']) expect((await view(bad)).statusCode, bad).toBe(400);
  });

  it('cadastro manual: segredo uma vez, só o resumo no banco, trilha gravada e nada para a empresa B', async () => {
    const headers = { authorization: `Bearer ${await jwt(ana)}` };
    const created = await context.app.inject({ method: 'POST', url: '/api/oauth/clients', headers, payload: { name: 'Sistema SINTETICO', redirectUris: [REDIRECT], confidential: true } });
    expect(created.statusCode).toBe(201);
    const { client, clientSecret } = created.json().data;
    expect(await rows(A, 'SELECT secret_hash FROM public.oauth_clients WHERE id = $1', client.id)).toEqual([{ secret_hash: createHash('sha256').update(clientSecret).digest('hex') }]);
    expect(await rows(A, 'SELECT action, user_id FROM public.oauth_audit_events WHERE client_id = $1', client.clientId)).toEqual([{ action: 'cliente_cadastrado', user_id: ana }]);
    const list = async (scope: EstoqueScope) => (await context.app.inject({ method: 'GET', url: '/api/oauth/clients', headers: { authorization: `Bearer ${await jwt(ana, scope)}` } })).body;
    expect(await list(A)).toContain(client.clientId);
    expect(await list(A)).not.toContain(clientSecret);
    expect(await list(B)).not.toContain(client.clientId);
    expect((await context.app.inject({ method: 'DELETE', url: `/api/oauth/clients/${client.id}`, headers: { authorization: `Bearer ${await jwt(ana, B)}` } })).statusCode).toBe(404);
    expect((await context.app.inject({ method: 'POST', url: '/api/oauth/clients', headers: { authorization: `Bearer ${await jwt(beto)}` }, payload: {} })).statusCode).toBe(403);
  });

  it('limpeza: código vencido há 1 dia e token vencido ou revogado há 90 dias; o resto fica, e só na própria empresa', async () => {
    const make = async (scope: EstoqueScope) => {
      await tokens(ana, {}, scope);
      const [grant] = await rows(scope, 'SELECT id, client_ref FROM public.oauth_grants WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1', scope.companyId);
      const code = async (age: string) => {
        const grantId = randomUUID();
        await rows(scope, `INSERT INTO public.oauth_grants (id, tenant_id, company_id, user_id, client_ref, client_id, scopes, resource, refresh_allowed, created_by) VALUES ($1, $2, $3, $4, $5, $6, '["sales:read"]', $7, true, $4)`, grantId, scope.tenantId, scope.companyId, ana, grant!.client_ref, CIMD, API);
        const [row] = await rows(scope, `INSERT INTO public.oauth_codes (tenant_id, company_id, grant_id, code_hash, code_challenge, redirect_uri, expires_at, created_at, created_by)
          VALUES ($1, $2, $3, $4, $5, $6, now() - $7::interval, now() - $7::interval - interval '1 minute', $8) RETURNING id`, scope.tenantId, scope.companyId, grantId, createHash('sha256').update(randomUUID()).digest('hex'), s256Challenge(VERIFIER), REDIRECT, age, ana);
        return String(row!.id);
      };
      const token = async (expired: string, revoked: string | null) => {
        const [row] = await rows(scope, `INSERT INTO public.oauth_tokens (tenant_id, company_id, family_id, kind, token_hash, user_id, client_id, scopes, resource, expires_at, created_at, revoked_at, revoked_reason, created_by)
          VALUES ($1, $2, $3, 'renovacao', $4, $5, $6, '["sales:read"]', $7, now() - $8::interval, now() - $8::interval - interval '30 days', now() - $9::interval, CASE WHEN $9::text IS NULL THEN NULL ELSE 'pessoa' END, $5) RETURNING id`,
        scope.tenantId, scope.companyId, grant!.id, createHash('sha256').update(randomUUID()).digest('hex'), ana, CIMD, API, expired, revoked);
        return String(row!.id);
      };
      return {
        gone: [await code('25 hours'), await token('91 days', '95 days'), await token('70 days', '91 days')],
        kept: [await code('23 hours'), await token('89 days', '89 days'), await token('70 days', '80 days')],
      };
    };
    const a = await make(A);
    const b = await make(B);
    const existing = async (scope: EstoqueScope) => (await rows(scope, 'SELECT id::text FROM public.oauth_codes WHERE company_id = $1 UNION ALL SELECT id::text FROM public.oauth_tokens WHERE company_id = $1', scope.companyId)).map((row) => row.id);
    const before = (await existing(A)).length;
    expect(await purgeExpiredOAuth(context.database, A, 1000)).toEqual({ codes: 1, tokens: 2 });
    const after = await existing(A);
    expect(after).toHaveLength(before - 3);
    for (const id of a.gone) expect(after).not.toContain(id);
    for (const id of a.kept) expect(after).toContain(id);
    expect(await existing(B)).toEqual(expect.arrayContaining([...b.gone, ...b.kept]));
    expect(await purgeExpiredOAuth(context.database, A, 1000)).toEqual({ codes: 0, tokens: 0 });

    // Direto no banco: a aplicação não apaga linha nem limpa outra empresa.
    const denied = async (text: string, ...values: unknown[]) => {
      await app1.query('BEGIN');
      try {
        await app1.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
        return await app1.query(text, values).then(() => 'passou', (error: { code: string }) => error.code);
      } finally {
        await app1.query('ROLLBACK');
      }
    };
    expect(await denied('DELETE FROM public.oauth_tokens')).toBe('42501');
    expect(await denied('SELECT dz23_private.oauth_purge_expired($1, $2, 10)', B.tenantId, B.companyId)).toBe('42501');
    expect(await denied('SELECT dz23_private.oauth_purge_expired($1, $2, 0)', A.tenantId, A.companyId)).toBe('22023');
  });

  it('limpeza: down → up refaz tudo', async () => {
    const strip = (path: string) => readFileSync(new URL(path, scripts), 'utf8');
    for (const path of ['down/20270101000450_f7_oauth_limpeza.sql', '20270101000450_f7_oauth_limpeza.sql']) {
      await admin.query('BEGIN');
      await admin.query(strip(path));
      await admin.query('COMMIT');
      const [found] = (await admin.query<{ fn: string | null }>("SELECT to_regprocedure('dz23_private.oauth_purge_expired(text, text, integer)')::text AS fn")).rows;
      expect(found!.fn === null, path).toBe(path.startsWith('down/'));
    }
    expect(await purgeExpiredOAuth(context.database, A, 10)).toEqual({ codes: 0, tokens: 0 });
  });

  it('código, token, estado e retorno não estão na saída do servidor, nas trilhas nem em coluna em claro', async () => {
    const redirectTo = await consent(ana);
    const code = new URL(redirectTo).searchParams.get('code')!;
    const pair = await exchange(redirectTo);
    await form('/oauth/token', { grant_type: 'authorization_code', client_id: CIMD, code, code_verifier: VERIFIER });
    await context.app.inject({ method: 'GET', url: `/oauth/authorize?${new URLSearchParams(params()).toString()}`, headers: { 'x-request-id': pair.access_token } });
    await call(pair.access_token);
    await call(pair.access_token, '/api/finance/titles');
    const log = output.join('');
    expect(log).toContain('request_completed');
    expect(log).toContain('/oauth/token');
    const dump = JSON.stringify([
      await rows(A, 'SELECT * FROM public.oauth_audit_events'), await rows(A, 'SELECT * FROM public.oauth_tokens'), await rows(A, 'SELECT * FROM public.oauth_grants'), await rows(A, 'SELECT * FROM public.billing_events'),
      await rows(A, 'SELECT * FROM public.audit_trail'), await rows(A, 'SELECT code_hash, code_challenge, expires_at FROM public.oauth_codes'), await rows(A, 'SELECT redirect_uri FROM public.oauth_codes'),
    ]);
    for (const secret of [code, pair.access_token, pair.refresh_token, STATE, redirectTo]) {
      expect(log.includes(secret), `log ${secret.slice(0, 9)}`).toBe(false);
      expect(dump.includes(secret), `banco ${secret.slice(0, 9)}`).toBe(false);
    }
    for (const text of [REDIRECT, encodeURIComponent(REDIRECT), VERIFIER]) expect(log.includes(text), text).toBe(false);
    expect(log).not.toMatch(/dz23_o(?:at|rt|ac|cs)_/u);
  });
});
