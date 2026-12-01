import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { SerasaAdapter, drizzleCreditChecksStore } from '../api/src/credit/index.js';
import { DatabaseService } from '../api/src/database/index.js';
import { drizzlePartiesStore } from '../api/src/parties/index.js';
import { registerCreditChecksRoutes } from '../api/src/plugins/credit-checks.js';
import { registerPartiesRoutes } from '../api/src/plugins/parties.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { startSerasaSimulator, type SerasaSimulator } from '../scripts/simuladores/serasa-simulador.js';
import { buildTestApp } from './helpers/app.js';
import { cnpjEndingWith } from './helpers/credit-documents.js';
import { cobrancaComPlanoPara } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F2-B5 pela API inteira no Postgres real (migração 20261202001000_f2_consultas_de_credito.sql), banco
 * descartável dz23_f2_b5; a API conecta como dz23_app (RLS) e o provedor é o adaptador REAL da Serasa
 * falando com o simulador local (loopback). Perfis lidos do banco (presets provisionados por empresa).
 *   - financeiro consulta: linha em credit_checks (resumo, centavos certos), parties.credit_status e
 *     credit.check na audit_trail, na mesma transação;
 *   - 5 pedidos simultâneos com a mesma idempotencyKey: UMA linha e UM relatório pedido ao provedor;
 *   - outra chave em menos de 30 dias: reaproveita, sem novo pedido ao provedor;
 *   - prazo estourado: 504 e nada gravado;
 *   - vendedor não consulta (403) mas lê o histórico; empresa B não vê nem grava a consulta da A;
 *   - dz23_app não altera nem apaga consulta; FK recusa pessoa de outra empresa.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const users = { financeiroA: randomUUID(), vendedorA: randomUUID(), atendenteA: randomUUID(), donoB: randomUUID() };
type UserKey = keyof typeof users;
const memberships: Record<UserKey, { company: string; role: string; preset: string }> = {
  financeiroA: { company: companyA, role: 'operator', preset: 'financeiro' },
  vendedorA: { company: companyA, role: 'sales', preset: 'vendedor' },
  atendenteA: { company: companyA, role: 'operator', preset: 'atendente' },
  donoB: { company: companyB, role: 'company_owner', preset: 'dono' },
};
const CLIENT = { clientId: `b5-${run}`, clientSecret: `segredo-${run}` };

type PgError = { code?: string };

describeWithDatabase('F2-B5: consulta de crédito no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const appClient = new Client({ connectionString: appUrl });
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let database: DatabaseService;
  let simulator: SerasaSimulator;

  beforeAll(async () => {
    await admin.connect();
    await appClient.connect();
    await cleanup();
    await seed();
    simulator = await startSerasaSimulator({ ...CLIENT, slowDelayMs: 4_000 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '10', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    const audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const parties = { store: drizzlePartiesStore(database), audit };
    const credit = {
      store: drizzleCreditChecksStore(database),
      provider: new SerasaAdapter({ baseUrl: simulator.url, network: 'loopback', ...CLIENT, timeoutMs: 1_500 }),
      costHintCents: 1_290,
      audit,
    };
    context = await buildTestApp(
      { DATABASE_URL: appUrl, DATABASE_POOL_MAX: '10', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000' },
      {
        moduleAccess: new InMemoryWorkspaceModuleAccessService(),
        billing: cobrancaComPlanoPara('business', [{ tenantId, companyId: companyA }, { tenantId, companyId: companyB }]),
        parties,
      },
    );
    // Junção (app.ts/helpers/app.ts): antes de aplicada, o próprio teste registra as rotas com as mesmas dependências.
    if (!context.app.hasRoute({ method: 'GET', url: '/api/parties' })) await registerPartiesRoutes(context.app, parties);
    if (!context.app.hasRoute({ method: 'POST', url: '/api/parties/:id/credit-checks' })) await registerCreditChecksRoutes(context.app, credit);
    await context.app.ready();
  }, 120_000);

  afterAll(async () => {
    try {
      await context?.close();
      await database?.shutdown();
      await simulator?.close();
      await cleanup();
    } finally {
      await appClient.end();
      await admin.end();
    }
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.credit_checks WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(users)]);
  }

  async function asApp<T extends Record<string, unknown>>(text: string, values: unknown[], scopeCompany: string): Promise<T[]> {
    await appClient.query('BEGIN');
    try {
      await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, scopeCompany]);
      const { rows } = await appClient.query<T>(text, values);
      await appClient.query('COMMIT');
      return rows;
    } catch (error) {
      await appClient.query('ROLLBACK');
      throw error;
    }
  }

  async function pgErrorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    throw new Error('esperava erro do Postgres');
  }

  async function seed(): Promise<void> {
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F2-B5', 'active')", [tenantId, `f2b5-${run}`]);
    for (const [company, label] of [[companyA, 'a'], [companyB, 'b']] as const) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [company, tenantId, `f2b5-${label}-${run}`, `Empresa ${label.toUpperCase()} F2-B5`]);
      await asApp('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, company], company);
    }
    for (const key of Object.keys(users) as UserKey[]) {
      const { company, role, preset } = memberships[key];
      const profile = await admin.query<{ id: string }>(
        'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, company, preset],
      );
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `f2b5-${key}-${run}@exemplo.test`, `F2-B5 ${key}`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, users[key]]);
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, company, users[key], role, profile.rows[0]!.id],
      );
    }
  }

  async function token(key: UserKey): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    return new SignJWT({ tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId, companyId: memberships[key].company }] } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(users[key]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }

  async function call(key: UserKey, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) {
    return context.app.inject({ method, url, headers: { authorization: `Bearer ${await token(key)}` }, ...(payload ? { payload } : {}) });
  }

  type Body = { data: Record<string, unknown> & { id?: string; check?: Record<string, unknown>; reused?: boolean; items?: Array<Record<string, unknown>> }; error: { code: string } | null };
  const json = (response: { body: string }) => JSON.parse(response.body) as Body;

  async function customer(key: UserKey, last: number): Promise<string> {
    const response = await call(key, 'POST', '/api/parties', {
      idempotencyKey: `f2b5-${randomUUID()}`, kind: 'pj', roles: ['customer'], name: `Cliente final ${last} ${run}`, document: cnpjEndingWith(last),
    });
    expect(response.statusCode, response.body).toBe(201);
    return json(response).data.id!;
  }

  const reportRequests = () => simulator.requests.filter((request) => request.method === 'GET').length;
  const ask = (key: UserKey, partyId: string, payload: Record<string, unknown> = {}) =>
    call(key, 'POST', `/api/parties/${partyId}/credit-checks`, { confirmCost: true, idempotencyKey: `f2b5-${randomUUID()}`, ...payload });

  it('financeiro consulta: resumo em credit_checks, credit_status da pessoa e credit.check na trilha, na empresa A', async () => {
    const partyId = await customer('financeiroA', 1);
    const response = await ask('financeiroA', partyId);
    expect(response.statusCode, response.body).toBe(201);
    const check = json(response).data.check!;
    expect(check).toMatchObject({ recommendation: 'analisar', riskBand: 'alto', score: 420, negativeRecords: { count: 3, totalCents: 180_050 }, protests: { count: 1, totalCents: 82_000 } });

    const rows = await admin.query(
      'SELECT company_id, party_id::text, provider, score, risk_band, negative_count, negative_total::text, protest_count, protest_total::text, lawsuit_count, bankruptcy, recommendation, legal_basis, requested_by FROM public.credit_checks WHERE id = $1',
      [check.id],
    );
    expect(rows.rows).toEqual([{
      company_id: companyA, party_id: partyId, provider: 'simulador', score: 420, risk_band: 'alto', negative_count: 3, negative_total: '1800.50',
      protest_count: 1, protest_total: '820.00', lawsuit_count: 1, bankruptcy: false, recommendation: 'analisar',
      legal_basis: 'protecao_credito_lgpd_art7_x', requested_by: users.financeiroA,
    }]);
    expect((await admin.query('SELECT credit_status FROM public.parties WHERE id = $1', [partyId])).rows).toEqual([{ credit_status: 'atencao' }]);
    const audit = await admin.query("SELECT company_id, actor_id, resource, summary FROM public.audit_trail WHERE tenant_id = $1 AND action = 'credit.check' AND record_id = $2", [tenantId, partyId]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ company_id: companyA, actor_id: users.financeiroA, resource: 'parties' });
    expect(audit.rows[0].summary).not.toMatch(/420|analisar|alto/u);
  });

  it('5 pedidos simultâneos com a mesma idempotencyKey: uma linha, um relatório pedido ao provedor, um evento', async () => {
    const partyId = await customer('financeiroA', 0);
    const before = reportRequests();
    const payload = { confirmCost: true, force: true, idempotencyKey: `f2b5-${randomUUID()}` };
    const responses = await Promise.all(Array.from({ length: 5 }, () => call('financeiroA', 'POST', `/api/parties/${partyId}/credit-checks`, payload)));
    expect(responses.map((response) => response.statusCode)).toEqual([201, 201, 201, 201, 201]);
    expect(new Set(responses.map((response) => json(response).data.check!.id)).size).toBe(1);
    expect(reportRequests() - before).toBe(1);
    expect((await admin.query('SELECT count(*)::int AS n FROM public.credit_checks WHERE party_id = $1', [partyId])).rows).toEqual([{ n: 1 }]);
    expect((await admin.query("SELECT count(*)::int AS n FROM public.audit_trail WHERE tenant_id = $1 AND action = 'credit.check' AND record_id = $2", [tenantId, partyId])).rows).toEqual([{ n: 1 }]);

    // Outra chave em menos de 30 dias: reaproveita (200, reused), sem novo pedido ao provedor.
    const again = await ask('financeiroA', partyId);
    expect(again.statusCode).toBe(200);
    expect(json(again).data.reused).toBe(true);
    expect(reportRequests() - before).toBe(1);
  });

  it('prazo estourado: 504 CREDIT_PROVIDER_TIMEOUT e nada gravado (nem a situação da pessoa)', async () => {
    const partyId = await customer('financeiroA', 3);
    const response = await ask('financeiroA', partyId);
    expect(response.statusCode).toBe(504);
    expect(json(response).error?.code).toBe('CREDIT_PROVIDER_TIMEOUT');
    expect((await admin.query('SELECT count(*)::int AS n FROM public.credit_checks WHERE party_id = $1', [partyId])).rows).toEqual([{ n: 0 }]);
    expect((await admin.query('SELECT credit_status FROM public.parties WHERE id = $1', [partyId])).rows).toEqual([{ credit_status: 'sem_consulta' }]);
  }, 30_000);

  it('vendedor não consulta (403, nada pedido ao provedor) mas lê o histórico; atendente não lê', async () => {
    const partyId = await customer('financeiroA', 7);
    const before = reportRequests();
    const denied = await ask('vendedorA', partyId);
    expect(denied.statusCode).toBe(403);
    expect(reportRequests()).toBe(before);
    expect((await ask('financeiroA', partyId)).statusCode).toBe(201);
    const history = await call('vendedorA', 'GET', `/api/parties/${partyId}/credit-checks`);
    expect(history.statusCode).toBe(200);
    expect(json(history).data.items).toHaveLength(1);
    expect((await call('atendenteA', 'GET', `/api/parties/${partyId}/credit-checks`)).statusCode).toBe(403);
  });

  it('empresa B não vê nem grava a consulta da A (API e RLS); FK recusa pessoa de outra empresa', async () => {
    const partyId = await customer('financeiroA', 8);
    const created = await ask('financeiroA', partyId);
    expect(created.statusCode).toBe(201);
    const checkId = json(created).data.check!.id as string;

    expect((await call('donoB', 'GET', `/api/parties/${partyId}/credit-checks`)).statusCode).toBe(404);
    expect((await call('donoB', 'POST', `/api/parties/${partyId}/credit-checks`, { confirmCost: true, idempotencyKey: `f2b5-${randomUUID()}` })).statusCode).toBe(404);
    expect(await asApp('SELECT id FROM public.credit_checks WHERE id = $1', [checkId], companyB)).toEqual([]);
    expect(await asApp('SELECT id FROM public.credit_checks WHERE id = $1', [checkId], companyA)).toHaveLength(1);

    const insert = (company: string, party: string) => asApp(
      `INSERT INTO public.credit_checks (id, tenant_id, company_id, party_id, provider, protocol, checked_at, risk_band, negative_count, negative_total, protest_count, protest_total, recommendation, requested_by, idempotency_key, created_by, updated_by)
       VALUES ($1, $2, $3, $4, 'simulador', 'p', now(), 'baixo', 0, 0, 0, 0, 'aprovar', 'x', $5, 'x', 'x')`,
      [randomUUID(), tenantId, company, party, `f2b5-${randomUUID()}`],
      companyB,
    );
    // Linha da A gravada com o escopo da B: RLS recusa.
    expect((await pgErrorOf(insert(companyA, partyId))).code).toBe('42501');
    // Linha da B apontando para pessoa da A: a FK composta recusa.
    expect((await pgErrorOf(insert(companyB, partyId))).code).toBe('23503');
  });

  it('dz23_app não altera nem apaga consulta feita (sem UPDATE/DELETE)', async () => {
    const [row] = await asApp<{ id: string }>('SELECT id::text FROM public.credit_checks LIMIT 1', [], companyA);
    expect(row).toBeDefined();
    expect((await pgErrorOf(asApp("UPDATE public.credit_checks SET recommendation = 'aprovar' WHERE id = $1", [row!.id], companyA))).code).toBe('42501');
    expect((await pgErrorOf(asApp('DELETE FROM public.credit_checks WHERE id = $1', [row!.id], companyA))).code).toBe('42501');
  });
});
