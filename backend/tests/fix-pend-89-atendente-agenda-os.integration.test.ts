import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { membershipRoleToActorRole } from '../api/src/security/rbac/membership-actor-role.js';
import {
  createPostgresServiceOrderExecution, createServiceOrderModule, postgresServiceOrderBackend, postgresServiceOrderExecutionDeps,
} from '../api/src/service-orders/index.js';
import { PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlanoPara } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * FIX-PEND-89 no Postgres real (migração 20261222000300_fix_pend_89_atendente_agenda_os.sql), banco descartável dz23_fixp89,
 * pela API inteira (a API conecta como dz23_app, RLS ativo; o perfil de cada pessoa é o perfil PRONTO provisionado pela
 * função do banco e gravado no vínculo company_memberships.access_profile_id — nada vem de presets.ts em memória):
 *   - o atendente da empresa A agenda uma OS da A para o técnico: 201, a OS fica agendada e o agendamento aponta a OS;
 *   - o técnico não agenda (agenda só editar, sem criar): 403 ACCESS_ACTION_DENIED antes do corpo, nada muda;
 *   - o atendente da empresa B não agenda OS da A: o mesmo 404 da OS inexistente, nada muda na A;
 *   - migração: empresa nova nasce com service_orders [view, edit] no atendente; ciclo up → down → up (numa transação
 *     desfeita no fim): o down devolve [view] e volta a função ao corpo da 20261221000100; o up devolve; concessão
 *     divergente → up e down param antes de mudar; down fora de transação recusa; dz23_app não alarga o perfil pronto.
 * Como na F6-A1 (setAsideForeignPresets): a conferência final do up/down vale para o banco inteiro; nas transações
 * desfeitas, perfis prontos que outras suítes deixaram no banco ficam de lado e voltam intactos com o ROLLBACK.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const NAME = '20261222000300_fix_pend_89_atendente_agenda_os.sql';
const upSql = read(new URL(NAME, scriptsDir));
const downSql = read(new URL(`down/${NAME}`, scriptsDir));
const f6a1Sql = read(new URL('20261221000100_f6_acesso_relatorios.sql', scriptsDir));
const f6a1Body = f6a1Sql.slice(f6a1Sql.indexOf('AS $provision$') + 'AS $provision$'.length, f6a1Sql.indexOf('$provision$;', f6a1Sql.indexOf('AS $provision$')));
const DOWN_MARKER = "SELECT pg_catalog.set_config('dz23.fixp89_down_xid', pg_catalog.txid_current()::text, true);";

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companies = { a: randomUUID(), b: randomUUID(), c: randomUUID() };
const users = { donoA: randomUUID(), atendenteA: randomUUID(), tecnicoA: randomUUID(), atendenteB: randomUUID(), tecnicoB: randomUUID() };
type UserKey = keyof typeof users;
const memberships: Record<UserKey, { company: 'a' | 'b'; role: string; preset: string }> = {
  donoA: { company: 'a', role: 'company_owner', preset: 'dono' },
  atendenteA: { company: 'a', role: 'operator', preset: 'atendente' },
  tecnicoA: { company: 'a', role: 'operator', preset: 'tecnico' },
  atendenteB: { company: 'b', role: 'operator', preset: 'atendente' },
  tecnicoB: { company: 'b', role: 'operator', preset: 'tecnico' },
};
const customers = { a: randomUUID(), b: randomUUID() };

type PgError = { code?: string; message?: string };
type GrantRow = { preset_key: string; resource: string; actions: string[]; own_only: boolean };

const isFix = (row: { preset_key: string; resource: string }) => row.preset_key === 'atendente' && row.resource === 'service_orders';
const sortRows = (rows: GrantRow[]) => [...rows]
  .sort((left, right) => left.preset_key.localeCompare(right.preset_key) || left.resource.localeCompare(right.resource));
const currentMatrix = (): GrantRow[] => sortRows(PRESET_PROFILE_KEYS.flatMap((key) => PRESET_PROFILES[key].grants
  .map((grant) => ({ preset_key: key, resource: grant.resource, actions: [...grant.actions], own_only: grant.ownOnly }))));
/** A matriz como a F6-A1 (20261221000100) deixou: a atual com o atendente só vendo as OS. */
const beforeMatrix = (): GrantRow[] => currentMatrix().map((row) => (isFix(row) ? { ...row, actions: ['view'], own_only: false } : row));

describeWithDatabase('FIX-PEND-89: o atendente pronto agenda OS; o técnico não; empresa B não agenda OS da A (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const appClient = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let module: ReturnType<typeof createServiceOrderModule<DatabaseTransaction>>;
  const clock = { now: () => new Date('2026-12-22T13:00:00.000Z') };
  let seq = 0;
  const key = (label: string) => `chave-fixp89-${label}-${++seq}-${run}`;

  beforeAll(async () => {
    await admin.connect();
    await appClient.connect();
    await seed();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const backend = postgresServiceOrderBackend(database, { execution: createPostgresServiceOrderExecution({ now: clock.now }) });
    module = createServiceOrderModule<DatabaseTransaction>({ backend, storage: new MemoryServiceOrderStorage(), clock });
    context = await buildTestApp(
      { DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' },
      {
        billing: cobrancaComPlanoPara('business', [{ tenantId, companyId: companies.a }, { tenantId, companyId: companies.b }]),
        // A trilha é a do app de teste (gancho real; armazenamento em memória, conferido em context.auditTrail).
        serviceOrders: { backend, storage: new MemoryServiceOrderStorage(), clock },
        serviceOrdersExecution: { backend, execution: postgresServiceOrderExecutionDeps({ now: clock.now }), clock },
      } as unknown as Parameters<typeof buildTestApp>[1],
    );
  }, 120_000);

  afterAll(async () => {
    // Banco descartável (apagado no fim da tarefa): OS e agenda têm gatilho de só-inserção; o resto do inquilino fica no banco.
    await context?.close();
    await database?.shutdown();
    await appClient.end();
    await admin.end();
  });

  async function seed(): Promise<void> {
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-PEND-89', 'active')", [tenantId, `fixp89-${run}`]);
    for (const [label, companyId] of Object.entries(companies)) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status, type) VALUES ($1, $2, $3, 'Empresa SINTETICO FIX-PEND-89', 'active', 'services')",
        [companyId, tenantId, `fixp89-${label}-${run}`]);
    }
    // Os perfis prontos são gravados pela função do banco, como dz23_app no escopo de cada empresa (RLS). A C fica sem perfis.
    for (const companyId of [companies.a, companies.b]) await provision(companyId);
    for (const userKey of Object.keys(users) as UserKey[]) {
      const { company, role, preset } = memberships[userKey];
      const profile = await admin.query<{ id: string }>(
        'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, companies[company], preset],
      );
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[userKey], `fixp89-${userKey}-${run}@exemplo.test`, `FIX-PEND-89 ${userKey}`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, users[userKey]]);
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, companies[company], users[userKey], role, profile.rows[0]!.id],
      );
    }
    for (const label of ['a', 'b'] as const) {
      await asApp(companies[label], (client) => client.query(
        `INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente SINTETICO FIX-PEND-89', $4, $4, $4)`,
        [customers[label], tenantId, companies[label], users.donoA],
      ));
    }
  }

  /** Como dz23_app no escopo da empresa (RLS), numa transação confirmada. */
  async function asApp<T>(companyId: string, work: (client: Client) => Promise<T>): Promise<T> {
    await appClient.query('BEGIN');
    try {
      await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const result = await work(appClient);
      await appClient.query('COMMIT');
      return result;
    } catch (error) {
      await appClient.query('ROLLBACK');
      throw error;
    }
  }

  async function provision(companyId: string): Promise<number> {
    const { rows } = await asApp(companyId, (client) => client.query<{ created: number }>(
      'SELECT dz23_private.provision_company_access_presets($1, $2) AS created', [tenantId, companyId],
    ));
    return rows[0]!.created;
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** Papel do token = papel do RBAC que o vínculo dá; a empresa do token é a do vínculo. */
  async function token(userKey: UserKey): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    const role = membershipRoleToActorRole(memberships[userKey].role)!;
    return new SignJWT({
      tenantId, role, allowedRoles: [role], allowedCompanyIds: [{ tenantId, companyId: companies[memberships[userKey].company] }],
    } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(users[userKey]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }

  async function schedule(userKey: UserKey, orderId: string, body: Record<string, unknown>) {
    return context.app.inject({
      method: 'POST', url: `/api/service-orders/${orderId}/schedule`,
      headers: { authorization: `Bearer ${await token(userKey)}` }, payload: body,
    });
  }

  async function openOrder(label: 'a' | 'b'): Promise<string> {
    const ctx = serviceOrderContext({ tenantId, companyId: companies[label] }, label === 'a' ? users.donoA : users.atendenteB);
    const { order } = await module.orders.open(ctx, { customerPartyId: customers[label], technicianMemberId: null, reportedIssue: 'Defeito SINTETICO FIX-PEND-89', items: [] }, key('abrir'));
    return order.id;
  }

  /** A OS e os agendamentos dela, lidos como dz23_app no escopo da empresa da OS. */
  async function stateOf(companyId: string, orderId: string) {
    return asApp(companyId, async (client) => ({
      order: (await client.query<{ status: string; technician_member_id: string | null }>(
        'SELECT status, technician_member_id FROM service_orders WHERE id = $1', [orderId])).rows,
      appointments: (await client.query<{ professional_member_id: string; status: string }>(
        'SELECT professional_member_id, status FROM appointments WHERE service_order_id = $1 ORDER BY id', [orderId])).rows,
    }));
  }

  const bodyFor = (professional: string, label: string) => ({
    professionalMemberId: professional, startsAt: '2026-12-28T10:00:00-03:00', durationMin: 60, allowOutsideHours: true, idempotencyKey: key(label),
  });

  async function matrix(companyId: string): Promise<GrantRow[]> {
    const { rows } = await admin.query<GrantRow>(
      `SELECT profile.preset_key, grants.resource, grants.actions, grants.own_only
         FROM access_profile_grants AS grants JOIN access_profiles AS profile ON profile.id = grants.profile_id
        WHERE profile.company_id = $1 AND profile.is_system`,
      [companyId],
    );
    return sortRows(rows);
  }

  async function functionSource(): Promise<string> {
    return (await admin.query<{ source: string }>(
      "SELECT prosrc AS source FROM pg_proc WHERE oid = 'dz23_private.provision_company_access_presets(text, text)'::regprocedure",
    )).rows[0]!.source;
  }

  async function setAsideForeignPresets(): Promise<void> {
    await admin.query('UPDATE access_profiles SET is_system = false, preset_key = NULL WHERE is_system AND company_id <> ALL($1::text[])', [Object.values(companies)]);
  }

  async function foreignPresetCount(): Promise<number> {
    const { rows } = await admin.query<{ total: string }>(
      'SELECT count(*) AS total FROM access_profiles WHERE is_system AND company_id <> ALL($1::text[])', [Object.values(companies)],
    );
    return Number(rows[0]!.total);
  }

  /** O perfil pronto de atendente da empresa (a concessão é a linha (profile_id, 'service_orders')). */
  async function attendantProfileId(companyId: string): Promise<string> {
    return (await admin.query<{ id: string }>(
      "SELECT id::text FROM access_profiles WHERE company_id = $1 AND is_system AND preset_key = 'atendente'", [companyId],
    )).rows[0]!.id;
  }

  it('o perfil pronto do atendente, gravado pela função do banco, tem service_orders [view, edit]; o do técnico não mudou', async () => {
    for (const companyId of [companies.a, companies.b]) {
      const rows = await matrix(companyId);
      expect(rows).toEqual(currentMatrix());
      expect(rows).toContainEqual({ preset_key: 'atendente', resource: 'service_orders', actions: ['view', 'edit'], own_only: false });
      expect(rows).toContainEqual({ preset_key: 'atendente', resource: 'calendar', actions: ['view', 'create', 'edit'], own_only: false });
      expect(rows).toContainEqual({ preset_key: 'tecnico', resource: 'calendar', actions: ['view', 'edit'], own_only: true });
      expect(rows).toContainEqual({ preset_key: 'tecnico', resource: 'service_orders', actions: ['view', 'edit'], own_only: true });
    }
  });

  it('o atendente da A agenda uma OS da A para o técnico: 201, OS agendada com o técnico e o agendamento aponta a OS (no banco)', async () => {
    const orderId = await openOrder('a');
    const body = bodyFor(users.tecnicoA, 'atendente-a');
    const response = await schedule('atendenteA', orderId, body);
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().data).toMatchObject({
      replayed: false, order: { id: orderId, status: 'agendada' }, appointment: { serviceOrderId: orderId, professionalMemberId: users.tecnicoA },
    });
    expect(await stateOf(companies.a, orderId)).toEqual({
      order: [{ status: 'agendada', technician_member_id: users.tecnicoA }],
      appointments: [{ professional_member_id: users.tecnicoA, status: 'agendado' }],
    });
    // Trilha do app de teste (em memória), gravada pelo gancho na transação da mudança: quem agendou foi o atendente.
    expect(context.auditTrail).toBeInstanceOf(InMemoryAuditTrailStore);
    expect((context.auditTrail as InMemoryAuditTrailStore).rows.filter((row) => row.action === 'service_orders.scheduled' && row.recordId === orderId)
      .map((row) => ({ actorId: row.actorId, companyId: row.companyId }))).toEqual([{ actorId: users.atendenteA, companyId: companies.a }]);
    // Repetir o mesmo pedido não cria outro agendamento.
    const again = await schedule('atendenteA', orderId, body);
    expect(again.statusCode, again.body).toBe(200);
    expect((await stateOf(companies.a, orderId)).appointments).toHaveLength(1);
  });

  it('o técnico não agenda (agenda só editar, sem criar): 403 ACCESS_ACTION_DENIED antes do corpo; nada muda no banco', async () => {
    const orderId = await openOrder('a');
    const before = await stateOf(companies.a, orderId);
    expect(before).toEqual({ order: [{ status: 'aberta', technician_member_id: null }], appointments: [] });
    const refused = await schedule('tecnicoA', orderId, bodyFor(users.tecnicoA, 'tecnico-a'));
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json().error.code).toBe('ACCESS_ACTION_DENIED');
    // Corpo inválido: o mesmo 403 (o perfil decide antes de ler o corpo).
    const invalid = await schedule('tecnicoA', orderId, { lixo: true });
    expect(invalid.statusCode).toBe(403);
    expect(await stateOf(companies.a, orderId)).toEqual(before);
  });

  it('o atendente da B não agenda OS da A: o MESMO 404 da OS inexistente; nada muda na A', async () => {
    const orderId = await openOrder('a');
    const before = await stateOf(companies.a, orderId);
    const foreign = await schedule('atendenteB', orderId, bodyFor(users.tecnicoB, 'atendente-b-na-a'));
    const unknown = await schedule('atendenteB', randomUUID(), bodyFor(users.tecnicoB, 'atendente-b-inexistente'));
    expect([foreign.statusCode, unknown.statusCode]).toEqual([404, 404]);
    expect(foreign.json().error.code).toBe('SERVICE_ORDER_NOT_FOUND');
    expect(foreign.json().error.message).toBe(unknown.json().error.message);
    expect(await stateOf(companies.a, orderId)).toEqual(before);
    // Na própria empresa o atendente da B agenda normalmente (a decisão é a mesma do perfil pronto).
    const own = await openOrder('b');
    const scheduled = await schedule('atendenteB', own, bodyFor(users.tecnicoB, 'atendente-b-na-b'));
    expect(scheduled.statusCode, scheduled.body).toBe(201);
    expect((await stateOf(companies.b, own)).order).toEqual([{ status: 'agendada', technician_member_id: users.tecnicoB }]);
  });

  it('ciclo up → down → up: o down devolve [view] e a função da F6-A1; o up devolve [view, edit]; perfil próprio não muda', async () => {
    const custom = (await admin.query<{ id: string }>(
      "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Atendente próprio SINTETICO FIX-PEND-89') RETURNING id::text", [tenantId, companies.a],
    )).rows[0]!.id;
    await admin.query(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, 'service_orders', ARRAY['view', 'edit'], false)",
      [custom, tenantId, companies.a],
    );
    const ownGrants = async () => (await admin.query<{ resource: string; actions: string[]; own_only: boolean }>(
      'SELECT resource, actions, own_only FROM access_profile_grants WHERE profile_id = $1', [custom],
    )).rows;
    const foreignBefore = await foreignPresetCount();
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      await admin.query(downSql);
      expect(await matrix(companies.a)).toEqual(beforeMatrix());
      expect(await matrix(companies.b)).toEqual(beforeMatrix());
      expect(await functionSource()).toBe(f6a1Body);
      expect(await ownGrants()).toEqual([{ resource: 'service_orders', actions: ['view', 'edit'], own_only: false }]);
      // Empresa provisionada com a função antiga nasce como na F6-A1 (pelo migrador, DENTRO desta transação).
      const created = await admin.query<{ created: number }>('SELECT dz23_private.provision_company_access_presets($1, $2) AS created', [tenantId, companies.c]);
      expect(created.rows[0]!.created).toBe(11);
      expect(await matrix(companies.c)).toEqual(beforeMatrix());

      await admin.query(upSql);
      await admin.query(upSql);
      for (const companyId of Object.values(companies)) expect(await matrix(companyId)).toEqual(currentMatrix());
      expect(await functionSource()).toContain("('atendente', 'service_orders', ARRAY['view', 'edit']::text[], false)");
      expect(await functionSource()).not.toContain("('atendente', 'service_orders', ARRAY['view']::text[], false)");
      expect(await ownGrants()).toEqual([{ resource: 'service_orders', actions: ['view', 'edit'], own_only: false }]);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await matrix(companies.c)).toEqual([]);
    expect(await matrix(companies.a)).toEqual(currentMatrix());
    expect(await foreignPresetCount()).toBe(foreignBefore);
  });

  it('concessão divergente num atendente pronto: o up e o down param antes de mudar qualquer coisa (mensagem clara)', async () => {
    const profileId = await attendantProfileId(companies.a);
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      await admin.query("UPDATE access_profile_grants SET actions = ARRAY['view', 'delete'] WHERE profile_id = $1 AND resource = 'service_orders'", [profileId]);
      const before = { matrix: await matrix(companies.a), fn: await functionSource() };
      await admin.query('SAVEPOINT tentativa_up');
      const upError = await errorOf(admin.query(upSql));
      await admin.query('ROLLBACK TO SAVEPOINT tentativa_up');
      expect(upError.code).toBe('P0001');
      expect(upError.message).toMatch(/^DZ23_FIX_PEND_89_GRANT_DIVERGENTE/u);
      expect(upError.message).toContain('a migração parou sem mudar nada');
      expect(upError.message).toContain('1 atendente(s)');
      expect({ matrix: await matrix(companies.a), fn: await functionSource() }).toEqual(before);
      await admin.query('SAVEPOINT tentativa_down');
      const downError = await errorOf(admin.query(downSql));
      await admin.query('ROLLBACK TO SAVEPOINT tentativa_down');
      expect(downError.code).toBe('P0001');
      expect(downError.message).toMatch(/^DZ23_FIX_PEND_89_DOWN_GRANT_DIVERGENTE/u);
      expect({ matrix: await matrix(companies.a), fn: await functionSource() }).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await matrix(companies.a)).toEqual(currentMatrix());
  });

  it('down fora de transação explícita (psql sem BEGIN) recusa antes de mudar qualquer coisa', async () => {
    const before = { matrix: await matrix(companies.a), fn: await functionSource() };
    const at = downSql.indexOf(DOWN_MARKER);
    expect(at).toBeGreaterThan(-1);
    await admin.query(downSql.slice(0, at + DOWN_MARKER.length));
    const error = await errorOf(admin.query(downSql.slice(at + DOWN_MARKER.length)));
    expect(error.message).toBe('DZ23_FIX_PEND_89_DOWN_NOT_IN_TRANSACTION');
    expect({ matrix: await matrix(companies.a), fn: await functionSource() }).toEqual(before);
  });

  it('dz23_app não alarga nem apaga a concessão do atendente pronto (42501); a empresa B não lê as concessões da A', async () => {
    const profileId = await attendantProfileId(companies.a);
    const widen = await errorOf(asApp(companies.a, (client) => client.query(
      "UPDATE access_profile_grants SET actions = ARRAY['view', 'create', 'edit', 'delete', 'approve'] WHERE profile_id = $1 AND resource = 'service_orders'", [profileId],
    )));
    expect(widen).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });
    const seen = await asApp(companies.b, (client) => client.query<{ total: string }>(
      'SELECT count(*) AS total FROM access_profile_grants WHERE company_id = $1', [companies.a],
    ));
    expect(seen.rows[0]).toEqual({ total: '0' });
    expect(await matrix(companies.a)).toEqual(currentMatrix());
  });
});
