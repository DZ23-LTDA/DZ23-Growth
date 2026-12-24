import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import {
  AuditTrailService,
  DrizzleAuditTrailQueryRepository,
  DrizzleAuditTrailRepository,
} from '../api/src/audit-trail/index.js';
import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { registerAuditTrailRoutes } from '../api/src/plugins/audit-trail.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import '../api/src/plugins/auth.js';

/*
 * F1-D2 no Postgres real (banco descartável dz23_f1_d2):
 *   - cursor por (occurred_at, id) com microssegundos: 250 eventos, muitos no mesmo milissegundo,
 *     sem repetição nem buraco;
 *   - filtros combinados no SQL;
 *   - risco 2: a consulta e a exportação da empresa A nunca trazem evento da B (nem com cursor da B);
 *   - audit.view lido do perfil gravado no banco (access_profiles/grants), com o papel como reserva;
 *   - a exportação grava audit.export na própria trilha.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const users = {
  dono: randomUUID(),
  contador: randomUUID(),
  vendedor: randomUUID(),
  contadorSemAuditoria: randomUUID(),
  contadorSemPerfil: randomUUID(),
  contadorB: randomUUID(),
};
type UserKey = keyof typeof users;
const roles: Record<UserKey, { role: string; companyId: string }> = {
  dono: { role: 'company_owner', companyId: companyA },
  contador: { role: 'accountant', companyId: companyA },
  vendedor: { role: 'sales', companyId: companyA },
  contadorSemAuditoria: { role: 'accountant', companyId: companyA },
  contadorSemPerfil: { role: 'accountant', companyId: companyA },
  contadorB: { role: 'accountant', companyId: companyB },
};

function requestFor(companyId: string, actorId: string, ip = '198.51.100.30'): FastifyRequest {
  return {
    id: `req-${randomUUID()}`,
    ip,
    authenticated: true,
    actor: { id: actorId, role: 'manager', tenantId, companyId, companyIds: [companyId] },
    membershipContext: {
      actorId, tenantId, companyId, tenantRole: 'manager', companyRole: 'manager',
      status: 'active', allowedCompanyIds: [companyId], roles: ['manager'],
    },
  } as unknown as FastifyRequest;
}

describeWithDatabase('consulta e exportação da trilha no banco real (F1-D2)', () => {
  let fixtures: Pool;
  let database: DatabaseService;
  let audit: AuditTrailService;
  let app: FastifyInstance;
  const eventsA: string[] = [];

  beforeAll(async () => {
    fixtures = new Pool({ connectionString: migrationUrl, max: 1 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000',
    })));
    await seedMemberships(fixtures);

    const repository = new DrizzleAuditTrailRepository(database);
    audit = new AuditTrailService({ repository, ipSalt: 'sal-de-integracao-da-auditoria-d2-32-caracteres', nodeEnv: 'test' });
    // 250 eventos da A: 1 pelo serviço (com fórmula no resumo), 200 com clock_timestamp() (diferem
    // só em microssegundos, vários no mesmo milissegundo) e 49 com o MESMO instante (now() do
    // comando): o cursor precisa dos microssegundos e do id como desempate.
    await audit.record(requestFor(companyA, users.dono), {
      action: 'record.update', resource: 'products', recordId: 'rec-0', summary: '=HYPERLINK("http://mal","x"); evento 0',
    });
    const bulkInsert = (count: number, clock: string) => fixtures.query(
      `INSERT INTO public.audit_trail (tenant_id, company_id, occurred_at, actor_id, actor_kind, action, resource, record_id, summary)
       SELECT $1, $2, ${clock},
              CASE WHEN i % 5 = 0 THEN $3 ELSE $4 END, 'user',
              CASE WHEN i % 2 = 0 THEN 'record.update' ELSE 'record.create' END,
              CASE WHEN i % 3 = 0 THEN 'products' ELSE 'customers' END,
              'rec-' || (i % 10), 'evento A ' || i
         FROM pg_catalog.generate_series(1, $5::int) AS i`,
      [tenantId, companyA, users.dono, users.contador, count],
    );
    await bulkInsert(200, 'pg_catalog.clock_timestamp()');
    await bulkInsert(49, 'pg_catalog.now()');
    for (let index = 0; index < 5; index += 1) {
      await audit.record(requestFor(companyB, users.contadorB), {
        action: 'record.update', resource: 'customers', recordId: 'rec-1', summary: `segredo da B ${index}`,
      });
    }
    const { rows } = await fixtures.query<{ id: string }>(
      'SELECT id::text FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 ORDER BY occurred_at DESC, id DESC',
      [tenantId, companyA],
    );
    eventsA.push(...rows.map((row) => row.id));

    app = await buildApp(audit, repository, database);
  });

  afterAll(async () => {
    await app?.close();
    await database?.shutdown();
    await fixtures?.end();
  });

  it('a carga tem colisão de milissegundo (senão o teste de cursor não prova nada)', async () => {
    const { rows } = await fixtures.query<{ colisoes: number }>(
      `SELECT count(*)::int AS colisoes FROM (
         SELECT date_trunc('milliseconds', occurred_at) FROM public.audit_trail
          WHERE tenant_id = $1 AND company_id = $2 GROUP BY 1 HAVING count(*) > 1) AS grupos`,
      [tenantId, companyA],
    );
    expect(eventsA).toHaveLength(250);
    expect(rows[0]!.colisoes).toBeGreaterThan(1);
    const exact = await fixtures.query<{ maior: number }>(
      `SELECT max(total)::int AS maior FROM (
         SELECT count(*) AS total FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 GROUP BY occurred_at) AS grupos`,
      [tenantId, companyA],
    );
    expect(exact.rows[0]!.maior).toBe(49);
  });

  it('cursor: 250 eventos em páginas de 100, sem repetição nem buraco, na ordem do banco', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : '?limit=100';
      const response = await get('contador', `/api/audit${query}`);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      seen.push(...body.data.items.map((item: { id: string }) => item.id));
      cursor = body.data.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(250);
    expect(seen).toEqual(eventsA);
  });

  it('filtros combinados no SQL (usuário, recurso, registro e período)', async () => {
    // F1-FIX5: o dono vê o conteúdo de produtos; o Contador (sem produtos no perfil) recebe os mesmos
    // eventos, mas sem resumo com conteúdo, sem changes e sem o id do registro.
    const response = await get('dono', `/api/audit?actorId=${users.dono}&resource=products&recordId=rec-0&limit=100`);
    const items = response.json().data.items as Array<{ actorId: string; resource: string; recordId: string }>;
    const { rows } = await fixtures.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM public.audit_trail
        WHERE tenant_id = $1 AND company_id = $2 AND actor_id = $3 AND resource = 'products' AND record_id = 'rec-0'`,
      [tenantId, companyA, users.dono],
    );
    expect(items.length).toBe(rows[0]!.total);
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => item.actorId === users.dono && item.resource === 'products' && item.recordId === 'rec-0')).toBe(true);
    const restricted = (await get('contador', `/api/audit?actorId=${users.dono}&resource=products&recordId=rec-0&limit=100`)).json().data.items as Array<{ recordId: string | null; changes: unknown; restricted: boolean; summary: string }>;
    expect(restricted).toHaveLength(items.length);
    expect(restricted.every((item) => item.restricted && item.recordId === null && item.changes === null && item.summary.startsWith('Registro de Produtos'))).toBe(true);

    const future = await get('contador', '/api/audit?from=2099-01-01');
    expect(future.json().data.items).toEqual([]);
    const past = await get('contador', '/api/audit?to=2000-01-01');
    expect(past.json().data.items).toEqual([]);
  });

  it('risco 2: a A nunca vê evento da B, nem com o cursor da B; e a B só vê os seus', async () => {
    const listA = await get('contador', '/api/audit?limit=100&resource=customers&recordId=rec-1');
    expect(JSON.stringify(listA.json())).not.toContain('segredo da B');

    const listB = await get('contadorB', '/api/audit?limit=100');
    const itemsB = listB.json().data.items as Array<{ id: string; summary: string }>;
    expect(itemsB.map((item) => item.summary).sort()).toEqual([0, 1, 2, 3, 4].map((index) => `segredo da B ${index}`));
    expect(itemsB.some((item) => eventsA.includes(item.id))).toBe(false);

    // Cursor "emprestado" da B: na A só continua a paginar dentro da A.
    const firstPageB = await get('contadorB', '/api/audit?limit=2');
    const borrowed = firstPageB.json().data.nextCursor as string;
    const withBorrowedCursor = await get('contador', `/api/audit?limit=100&cursor=${encodeURIComponent(borrowed)}`);
    expect(withBorrowedCursor.statusCode).toBe(200);
    const ids = (withBorrowedCursor.json().data.items as Array<{ id: string }>).map((item) => item.id);
    expect(ids.every((id) => eventsA.includes(id))).toBe(true);

    const csv = await get('contador', '/api/audit/export.csv');
    expect(csv.statusCode).toBe(200);
    const body = csv.rawPayload.toString('utf8');
    expect(body).not.toContain('segredo da B');
  });

  it('exportação: CSV completo da A com fórmula neutralizada e evento audit.export gravado na A', async () => {
    const response = await get('dono', '/api/audit/export.csv');
    expect(response.statusCode).toBe(200);
    const lines = response.rawPayload.toString('utf8').slice(1).trimEnd().split('\r\n');
    // Cabeçalho + 250 eventos + as exportações anteriores deste arquivo (todas da A).
    expect(lines[0]).toBe('data_hora;usuario;tipo_ator;acao;recurso;registro;resumo;ip_hash;requisicao;feito_pela_ia;conexao');
    expect(lines.some((line) => line.includes(`;"'=HYPERLINK(""http://mal"",""x""); evento 0";`))).toBe(true);
    expect(lines.filter((line) => line.includes(';record.')).length).toBe(250);

    const { rows } = await fixtures.query<{ company_id: string; actor_id: string; actor_kind: string; resource: string }>(
      `SELECT company_id, actor_id, actor_kind, resource FROM public.audit_trail
        WHERE tenant_id = $1 AND action = 'audit.export' ORDER BY occurred_at`,
      [tenantId],
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.every((row) => row.company_id === companyA && row.resource === 'audit')).toBe(true);
    expect(rows.at(-1)).toMatchObject({ actor_id: users.dono, actor_kind: 'user' });
  });

  it('audit.view vem do perfil gravado: Vendedor 403, Contador 200, perfil sem auditoria 403, sem perfil cai no papel (200)', async () => {
    expect((await get('vendedor', '/api/audit')).statusCode).toBe(403);
    expect((await get('vendedor', '/api/audit/export.csv')).statusCode).toBe(403);
    expect((await get('contador', '/api/audit')).statusCode).toBe(200);
    expect((await get('contadorSemAuditoria', '/api/audit')).statusCode).toBe(403);
    expect((await get('contadorSemPerfil', '/api/audit')).statusCode).toBe(200);
  });

  async function get(user: UserKey, url: string) {
    return app.inject({ method: 'GET', url, headers: { 'x-test-actor': user } });
  }
});

async function buildApp(audit: AuditTrailService, repository: DrizzleAuditTrailRepository, database: DatabaseService): Promise<FastifyInstance> {
  const instance = Fastify();
  instance.decorateRequest('authenticated', false);
  instance.decorateRequest('actor', undefined);
  instance.decorateRequest('membershipContext', undefined);
  instance.addHook('onRequest', async (request) => {
    const key = request.headers['x-test-actor'] as UserKey | undefined;
    if (!key || !(key in users)) return;
    const { role, companyId } = roles[key];
    const actorId = users[key];
    request.authenticated = true;
    request.actor = { id: actorId, role, tenantId, companyId, companyIds: [companyId] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId, tenantId, companyId,
      tenantMembership: { tenantId, actorId, role, status: 'active' },
      tenantRole: role, companyRole: role, status: 'active', allowedCompanyIds: [companyId], roles: [role],
    } as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(instance);
  await registerAuditTrailRoutes(instance, ConfigService.fromEnv(validEnv()), {
    auditTrail: audit,
    repository,
    queryRepository: new DrizzleAuditTrailQueryRepository(database),
    accessService: new AccessService(new DatabaseAccessRepository(database)),
  });
  await instance.ready();
  return instance;
}

async function seedMemberships(fixtures: Pool): Promise<void> {
  await fixtures.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino D2', 'active')", [tenantId, `d2-${tenantId}`]);
  for (const [companyId, name] of [[companyA, 'Empresa A D2'], [companyB, 'Empresa B D2']] as const) {
    await fixtures.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [companyId, tenantId, `d2-${companyId}`, name]);
  }
  const profile = async (companyId: string, name: string, presetKey: string | null, auditActions: string[] | null) => {
    const { rows } = await fixtures.query<{ id: string }>(
      'INSERT INTO access_profiles (tenant_id, company_id, name, preset_key, is_system) VALUES ($1, $2, $3, $4, $5) RETURNING id::text',
      [tenantId, companyId, name, presetKey, presetKey !== null],
    );
    const id = rows[0]!.id;
    await fixtures.query(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'customers', ARRAY['view'])",
      [id, tenantId, companyId],
    );
    if (auditActions) {
      await fixtures.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'audit', $4::text[])",
        [id, tenantId, companyId, auditActions],
      );
    }
    return id;
  };
  const profiles = {
    dono: await profile(companyA, 'Dono', 'dono', null),
    contador: await profile(companyA, 'Contador', 'contador', ['view']),
    vendedor: await profile(companyA, 'Vendedor', 'vendedor', null),
    semAuditoria: await profile(companyA, 'Contador sem auditoria', null, null),
    contadorB: await profile(companyB, 'Contador', 'contador', ['view']),
  };
  const assigned: Record<UserKey, string | null> = {
    dono: profiles.dono,
    contador: profiles.contador,
    vendedor: profiles.vendedor,
    contadorSemAuditoria: profiles.semAuditoria,
    contadorSemPerfil: null,
    contadorB: profiles.contadorB,
  };
  for (const key of Object.keys(users) as UserKey[]) {
    const userId = users[key];
    const { role, companyId } = roles[key];
    await fixtures.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [userId, `${userId}@example.com`, `D2 ${key}`]);
    await fixtures.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'active')", [randomUUID(), tenantId, userId, role === 'company_owner' ? 'manager' : role]);
    await fixtures.query(
      "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
      [randomUUID(), tenantId, companyId, userId, role, assigned[key]],
    );
  }
}
