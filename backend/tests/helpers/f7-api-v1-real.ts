import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';

import { DrizzleAuditTrailRepository } from '../../api/src/audit-trail/index.js';
import { ConfigService } from '../../api/src/config/config.service.js';
import { DatabaseService } from '../../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../../api/src/finance/ledger-receivables.adapter.js';
import { postgresFinanceTitlesBackend } from '../../api/src/finance/ledger/titles.service.js';
import { s256Challenge } from '../../api/src/oauth-server/pkce.js';
import { drizzlePartiesStore } from '../../api/src/parties/index.js';
import { registerPublicApiV1 } from '../../api/src/plugins/public-api-v1.js';
import { databaseConnectionUsage } from '../../api/src/public-api/v1/connection-usage.js';
import { PostgresIdempotencyStore } from '../../api/src/public-api/v1/idempotency.js';
import { RedisRateWindowStore, SharedRateLimiter } from '../../api/src/public-api/v1/rate-limit.js';
import { PostgresCompanySandbox } from '../../api/src/public-api/v1/sandbox.js';
import { createRedisRuntimeClient } from '../../api/src/redis/connection/redis-client.adapter.js';
import { RedisService } from '../../api/src/redis/index.js';
import { postgresCompanyTimeZone, postgresReportReadExecutor } from '../../api/src/reports/engine/index.js';
import { postgresSalesLookups, postgresSalesStore } from '../../api/src/sales/sales.service.js';
import { WorkspaceModuleAccessService } from '../../api/src/workspace-records/workspace-module-access.service.js';
import { buildTestApp } from './app.js';
import { createTenantWithCompanies } from './f5-estoque-integracao.js';
import { validEnv } from './env.js';
import { RecordingCommissionsPort } from './sales-test-ports.js';

import type { Client } from 'pg';
import type { PublicApiV1Dependencies } from '../../api/src/plugins/public-api-v1.js';
import type { EstoqueScope } from './f5-estoque-integracao.js';

const OAUTH_CLIENT = 'https://app.sintetico.exemplo/oauth/cliente.json';
const OAUTH_REDIRECT = 'https://app.sintetico.exemplo/retorno';
const OAUTH_RESOURCE = 'http://localhost:3333/api/v1';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';

/*
 * F7-C2: o app montado com Postgres (dz23_app, RLS forçado) e Redis de verdade em tudo que a API v1 toca: pessoa, vínculo, perfil, plano, módulo,
 * chave, idempotência, telas e limites. Serve à integração, ao segundo processo dela e à medição. Dados SINTETICOS.
 */
export async function buildRealPublicApi(urls: { database: string; redis: string }, { countReads, ...over }: Pick<PublicApiV1Dependencies, 'limits' | 'idempotency' | 'now'> & { /** Conta as linhas lidas no banco, como em produção. */ countReads?: true } = {}, more: Parameters<typeof buildTestApp>[1] = {}) {
  const env = { DATABASE_URL: urls.database, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000', REDIS_URL: urls.redis, REDIS_CONNECTION_TIMEOUT: '2000', REDIS_COMMAND_TIMEOUT: '2000', RATE_LIMIT_MAX: '100000', LOG_LEVEL: 'trace' };
  const config = ConfigService.fromEnv(validEnv(env));
  const database = new DatabaseService(config);
  const redis = new RedisService(config, createRedisRuntimeClient);
  const publicApiV1: PublicApiV1Dependencies = { limiter: new SharedRateLimiter(new RedisRateWindowStore(redis)), idempotency: new PostgresIdempotencyStore(database), ...(countReads ? { usage: databaseConnectionUsage(database) } : {}), ...over };
  const context = await buildTestApp(env, {
    parties: { store: drizzlePartiesStore(database) },
    sales: { receivables: createLedgerReceivablesAdapter(database), commissions: new RecordingCommissionsPort(), store: postgresSalesStore(database), lookups: postgresSalesLookups(database) }, financeTitles: { backend: postgresFinanceTitlesBackend(database) }, inventoryV2: { backend: undefined },
    reportsLibrary: { executor: postgresReportReadExecutor(database), timeZoneOf: postgresCompanyTimeZone(database) },
    auditTrailRepository: new DrizzleAuditTrailRepository(database),
    // A ficha do aplicativo viria da internet.
    oauthServer: { clientMetadata: { resolve: async (clientId) => ({ clientId, name: 'Aplicativo SINTETICO', redirectUris: [OAUTH_REDIRECT], refreshAllowed: true }) } },
    // Depois da junção, buildTestApp já registra a API v1 com estas dependências.
    publicApiV1, ...more,
  } as Parameters<typeof buildTestApp>[1]);
  const { app } = context;
  // O app de teste nasce com os módulos e a marca de empresa de teste em memória; aqui valem os do banco e a assinatura real.
  Object.assign(app, { workspaceModuleAccess: new WorkspaceModuleAccessService(app.workspaceRecords, app.billing.features), companySandbox: new PostgresCompanySandbox(database) });
  if (!app.hasRoute({ method: 'GET', url: '/api/v1/contacts' })) await registerPublicApiV1(app, context.config, publicApiV1);
  await app.ready();
  const close = async () => { await Promise.allSettled([context.close(), database.shutdown(), redis.shutdown()]); };
  return { ...context, app, redis, close };
}

/** Sessão e token de aplicativo de verdade: sessão gravada no banco, tela de autorização, código e troca, tudo por HTTP. */
export function realIdentities({ app, sessions }: Pick<Awaited<ReturnType<typeof buildRealPublicApi>>, 'app' | 'sessions'>) {
  let sequence = 0;
  const session = async (userId: string, scope: EstoqueScope) => {
    const { id } = await sessions.createSession({ userId, tenantId: scope.tenantId, companyIds: [scope.companyId], allowedBusinessUnitIds: [], role: 'tenant_owner', metadata: {}, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    return new SignJWT({ tenantId: scope.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [scope], sessionId: id })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(userId).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  };
  const appToken = async (userId: string, scope: EstoqueScope, scopes: string[]) => {
    const params = {
      response_type: 'code', client_id: OAUTH_CLIENT, redirect_uri: OAUTH_REDIRECT, scope: scopes.join(' '), state: `estado-SINTETICO-${sequence += 1}-0123456789`, resource: OAUTH_RESOURCE, code_challenge: s256Challenge(VERIFIER), code_challenge_method: 'S256',
    };
    const authorization = `Bearer ${await session(userId, scope)}`;
    const view = await app.inject({ method: 'GET', url: '/api/oauth/consent', query: params, headers: { authorization } });
    const { requestHash, formToken } = view.json().data;
    const consent = await app.inject({
      method: 'POST', url: '/api/oauth/consent', headers: { authorization, origin: 'http://localhost:5173' }, payload: { params, requestHash, formToken, companyId: scope.companyId, decision: 'permitir', scopes: scopes.filter((item) => !item.startsWith('grupo:')) },
    });
    const code = new URL(consent.json().data.redirectTo).searchParams.get('code')!;
    const answer = await app.inject({
      method: 'POST', url: '/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ grant_type: 'authorization_code', client_id: OAUTH_CLIENT, code, code_verifier: VERIFIER, resource: OAUTH_RESOURCE }).toString(),
    });
    return (answer.json() as { access_token: string }).access_token;
  };
  return { session, appToken };
}

/** Executa na empresa, numa transação do migrador. */
export async function companyRows(admin: Client, scope: EstoqueScope, text: string, ...values: unknown[]): Promise<Array<Record<string, unknown>>> {
  await admin.query('BEGIN');
  try {
    await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
    const result = await admin.query<Record<string, unknown>>(text, values);
    await admin.query('COMMIT');
    return result.rows;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}

/** Empresas A e B do mesmo inquilino, com plano; Ana é dona das duas, Beto e Caio vendem na A. */
export async function seedPublicApiCompanies(admin: Client) {
  const [A, B] = (await createTenantWithCompanies(admin, 'f7-c2', 2)).scopes as [EstoqueScope, EstoqueScope];
  return { A, B, people: await seedPeopleAndPlan(admin, A, B) };
}

/** As pessoas e o plano sobre duas empresas que já existem. */
export async function seedPeopleAndPlan(admin: Client, A: EstoqueScope, B: EstoqueScope) {
  const people = { ana: randomUUID(), beto: randomUUID(), caio: randomUUID() };
  for (const [name, id] of Object.entries(people)) {
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [id, `f7c2-${id}@exemplo.test`, `${name} SINTETICO`]);
    await companyRows(admin, A, "INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, 'operator', 'active')", A.tenantId, id);
  }
  for (const [scope, id, role] of [[A, people.ana, 'company_owner'], [B, people.ana, 'company_owner'], [A, people.beto, 'sales'], [A, people.caio, 'sales']] as const) {
    await companyRows(admin, scope, "INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'active')", scope.tenantId, scope.companyId, id, role);
  }
  // O banco novo nasce sem o catálogo de planos.
  await admin.query("INSERT INTO public.plans (id, code, name, status) SELECT gen_random_uuid(), 'business', 'Avançado', 'active' WHERE NOT EXISTS (SELECT 1 FROM public.plans WHERE code = 'business')");
  for (const feature of ['api.public', 'modules.business', 'workspace.core', 'analytics.advanced']) {
    await admin.query("INSERT INTO public.plan_features (id, plan_id, feature_key, enabled) SELECT gen_random_uuid(), p.id, $1::text, true FROM public.plans p WHERE p.code = 'business' AND NOT EXISTS (SELECT 1 FROM public.plan_features f WHERE f.plan_id = p.id AND f.feature_key = $1::text)", [feature]);
  }
  for (const scope of [A, B]) {
    const customer = randomUUID();
    await companyRows(admin, scope, "INSERT INTO public.billing_customers (id, tenant_id, company_id, status) VALUES ($1, $2, $3, 'active')", customer, scope.tenantId, scope.companyId);
    await companyRows(admin, scope, `INSERT INTO public.subscriptions (id, tenant_id, company_id, billing_customer_id, plan_id, status, interval, current_period_start, current_period_end)
      VALUES (gen_random_uuid(), $1, $2, $3, (SELECT id FROM public.plans WHERE code = 'business'), 'active', 'monthly', now() - interval '1 day', now() + interval '20 days')`, scope.tenantId, scope.companyId, customer);
  }
  return people;
}
